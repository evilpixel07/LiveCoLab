import {
  BoxGeometry,
  BufferGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Group,
  HemisphereLight,
  LineBasicMaterial,
  LineSegments,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  RingGeometry,
  Scene,
  Shape,
  ShapeGeometry,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import type { Material, Object3D } from "three";
import { CENTER, CHART, FOCAL_LENGTH, FRAME, heightOf, monthX, TICKS } from "./perspective";
import type { Camera, Point3 } from "./perspective";
import { SAMPLE_ROWS } from "./sample";
import { GATHERED_DOTS, MARCH_INDEX, mix, OPENING_DOTS, OPENING_GRID } from "./story";
import type { Story } from "./story";

/** Chart space has z away from the viewer; three.js has it toward them. */
export const at = ([x, y, z]: Point3) => new Vector3(x, y, -z);

/** One unit of the pictures' drawing area, in chart space, at the usual distance. */
const UNIT = 0.0083;

const linePoints = SAMPLE_ROWS.map(({ visits }, index): Point3 => [
  monthX(index),
  heightOf(visits),
  CHART.back,
]);
const MARCH_POINT = linePoints[MARCH_INDEX] ?? CENTER;

/** Between January and February, on the line that Mira has just switched to. */
export const MIRA_POINT: Point3 = [
  (monthX(0) + monthX(1)) / 2,
  heightOf((SAMPLE_ROWS[0].visits + SAMPLE_ROWS[1].visits) / 2) - 0.06,
  CHART.back,
];
export { MARCH_POINT };

/** A view that puts every point where `project` puts it in the still pictures and the labels. */
export function createView(): PerspectiveCamera {
  const fieldOfView = MathUtils.radToDeg(2 * Math.atan(FRAME.height / 2 / FOCAL_LENGTH));
  return new PerspectiveCamera(fieldOfView, FRAME.width / FRAME.height, 1, 30);
}

export function aim(view: PerspectiveCamera, { yaw, pitch, distance }: Camera): void {
  const target = at(CENTER);
  view.position
    .set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
    .multiplyScalar(distance)
    .add(target);
  view.lookAt(target);
}

export interface Chart3d {
  canvas: HTMLCanvasElement;
  resize: (width: number, height: number, pixelRatio: number) => void;
  /** `seconds` only moves the opening's points. */
  render: (story: Story, seconds: number) => void;
  dispose: () => void;
}

/** The scene's objects, made once and moved for every frame. Throws when WebGL is unavailable. */
export function createChart3d(token: (name: string) => string): Chart3d {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true });
  const scene = new Scene();
  const view = createView();

  const primary = new Color(token("--color-primary"));
  const miraColor = new Color(token("--color-live-mira"));
  const devColor = new Color(token("--color-live-dev"));
  const surface = new Color(token("--color-surface"));
  const border = new Color(token("--color-border"));
  const text = new Color(token("--color-text"));

  // Transparent objects are drawn in the order they are added. What lies on the chart plane, and
  // the markers above it, skip the depth test: the camera never goes behind the plane.
  let order = 0;
  const add = <T extends Object3D>(object: T, parent: Object3D = scene): T => {
    object.renderOrder = order++;
    parent.add(object);
    return object;
  };
  const flat = (color: Color, opacity = 1) =>
    new MeshBasicMaterial({ color, opacity, transparent: true, depthTest: false });
  const lines = (segments: readonly (readonly [Point3, Point3])[]) =>
    add(
      new LineSegments(
        new BufferGeometry().setFromPoints(segments.flatMap(([from, to]) => [at(from), at(to)])),
        new LineBasicMaterial({ color: border, transparent: true, depthTest: false }),
      ),
    );

  scene.add(new HemisphereLight(surface, new Color(token("--color-surface-selected")), 2.2));
  const sun = new DirectionalLight(surface, 1.6);
  sun.position.set(-2, 5, 4);
  scene.add(sun);

  // Grid and planes
  const { width, height, front, back } = CHART;
  const openingGrid = lines(OPENING_GRID);
  const square = new PlaneGeometry(1, 1);
  const backPlane = add(new Mesh(square, flat(new Color(token("--color-canvas")))));
  backPlane.scale.set(width, height, 1);
  backPlane.position.copy(at([width / 2, height / 2, back]));
  const floor = add(new Mesh(square, flat(new Color(token("--color-surface-subtle")))));
  floor.scale.set(width, back - front, 1);
  floor.rotation.x = -Math.PI / 2;
  floor.position.copy(at([width / 2, 0, (front + back) / 2]));
  const chartGrid = lines([
    ...TICKS.map((tick): [Point3, Point3] => [
      [0, heightOf(tick), back],
      [width, heightOf(tick), back],
    ]),
    ...[0, 1, 2, 3, 4].map((x): [Point3, Point3] => [
      [x, 0, front],
      [x, 0, back],
    ]),
  ]);

  // Points and their shadows
  const disc = new CircleGeometry(1, 32);
  const shadowMaterial = flat(primary, 0.1);
  const shadows = OPENING_DOTS.map(() => {
    const shadow = add(new Mesh(disc, shadowMaterial));
    shadow.rotation.x = -Math.PI / 2;
    return shadow;
  });

  // Bars: flat shades, as in the still pictures, so that light never changes how they read.
  const shade = (color: Color, part: number, other: Color) =>
    new MeshBasicMaterial({ color: other.clone().lerp(color, part), transparent: true });
  const barFront = shade(primary, 1, surface);
  const barSide = shade(primary, 0.78, text);
  const barTop = shade(primary, 0.6, surface);
  const barMaterials = [barSide, barSide, barTop, barSide, barFront, barSide];
  const box = new BoxGeometry(0.6, 1, 0.6).translate(0, 0.5, 0);
  const bars = SAMPLE_ROWS.map((_row, index) => {
    const bar = add(new Mesh(box, barMaterials));
    bar.position.copy(at([monthX(index), 0, back - 0.3]));
    return bar;
  });

  const dotMaterial = new MeshLambertMaterial({ color: primary, transparent: true });
  const sphere = new SphereGeometry(0.095, 24, 16);
  const dots = OPENING_DOTS.map(() => add(new Mesh(sphere, dotMaterial)));

  // Line: one cylinder per step between months, drawn from its start
  const lineMaterial = flat(primary);
  const cylinder = new CylinderGeometry(2.5 * UNIT, 2.5 * UNIT, 1, 12).translate(0, 0.5, 0);
  const steps = linePoints.slice(1).map((to, index) => {
    const from = at(linePoints[index] ?? to);
    const way = at(to).sub(from);
    const step = add(new Mesh(cylinder, lineMaterial));
    step.position.copy(from);
    step.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), way.clone().normalize());
    return { step, length: way.length() };
  });

  // Everything below faces the viewer.
  const facing: Object3D[] = [];
  const marker = (point: Point3) => {
    const group = add(new Group());
    group.position.copy(at(point));
    group.scale.setScalar(UNIT);
    facing.push(group);
    return group;
  };
  const pointInside = flat(surface);
  const points = linePoints.map((point) => {
    const group = marker(point);
    add(new Mesh(disc, lineMaterial), group).scale.setScalar(9);
    add(new Mesh(disc, pointInside), group).scale.setScalar(5);
    return group;
  });
  const selectedMaterial = flat(devColor);
  const selected = marker(MARCH_POINT);
  add(new Mesh(new RingGeometry(11.5, 14.5, 32), selectedMaterial), selected);

  const arrow = new Shape([
    new Vector2(0, 0),
    new Vector2(6, -22),
    new Vector2(11, -13),
    new Vector2(21, -11),
  ]);
  const arrowGeometry = new ShapeGeometry(arrow);
  const miraMaterial = flat(miraColor);
  const mira = marker(MIRA_POINT);
  add(new Mesh(arrowGeometry, miraMaterial), mira);
  const devMaterial = flat(devColor);
  const dev = marker(MARCH_POINT);
  add(new Mesh(arrowGeometry, devMaterial), dev).position.set(10, -12, 0);

  const pinShape = new Shape();
  pinShape.moveTo(0, 0);
  pinShape.lineTo(-9, 14);
  pinShape.absarc(0, 29, 18, Math.PI + 0.98, -0.98, true);
  pinShape.lineTo(0, 0);
  const pinMaterial = flat(primary);
  const pin = marker(MARCH_POINT);
  const pinBody = add(new Mesh(new ShapeGeometry(pinShape, 24), pinMaterial), pin);

  const fade = (opacity: number, ...materials: Material[]) => {
    for (const material of materials) {
      material.opacity = opacity;
      material.visible = opacity > 0;
    }
  };

  return {
    canvas: renderer.domElement,
    resize(cssWidth, cssHeight, pixelRatio) {
      renderer.setPixelRatio(pixelRatio);
      renderer.setSize(cssWidth, cssHeight, false);
    },
    render(story, seconds) {
      aim(view, story.camera);
      for (const object of facing) object.quaternion.copy(view.quaternion);

      fade(1 - story.chart, openingGrid.material);
      fade(story.chart, backPlane.material, floor.material, chartGrid.material);

      fade(0.1 * (1 - story.gather), shadowMaterial);
      for (const [index, dot] of dots.entries()) {
        const [from, to] = [OPENING_DOTS[index] ?? CENTER, GATHERED_DOTS[index] ?? CENTER];
        const float = Math.sin(seconds * 0.9 + index * 1.9) * 0.05 * (1 - story.gather);
        const x = mix(from[0], to[0], story.gather);
        const z = -mix(from[2], to[2], story.gather);
        dot.position.set(x, mix(from[1], to[1], story.gather) + float, z);
        // The growing bar takes in its points.
        dot.visible = story.grow < 1;
        const shadow = shadows[index];
        shadow?.position.set(x, 0, z);
        shadow?.scale.setScalar(0.1 - float * 0.3);
      }

      fade(story.bars, barFront, barSide, barTop);
      for (const [index, bar] of bars.entries()) {
        bar.visible = story.grow > 0;
        bar.scale.y = Math.max(heightOf(SAMPLE_ROWS[index]?.visits ?? 0) * story.grow, 0.001);
      }

      const drawn = story.line * steps.length;
      for (const [index, { step, length }] of steps.entries()) {
        const part = Math.min(Math.max(drawn - index, 0), 1);
        step.visible = part > 0;
        step.scale.y = Math.max(part * length, 0.001);
      }
      for (const [index, point] of points.entries()) {
        point.visible = story.line > 0 && drawn >= index;
      }

      fade(story.dev, selectedMaterial, devMaterial);
      fade(story.mira, miraMaterial);
      fade(story.pin, pinMaterial);
      // The pin comes down onto March.
      pinBody.position.y = 12 + (1 - story.pin) * 50;

      renderer.render(scene, view);
    },
    dispose() {
      scene.traverse((object) => {
        if (!(object instanceof Mesh) && !(object instanceof LineSegments)) return;
        const { geometry, material } = object as Mesh;
        geometry.dispose();
        for (const each of [material].flat()) each.dispose();
      });
      renderer.dispose();
    },
  };
}
