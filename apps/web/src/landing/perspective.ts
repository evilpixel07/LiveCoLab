import { SAMPLE_ROWS } from "./sample";

/** A point of the chart's space: x along the months, y up with the visits, z away from the viewer. */
export type Point3 = readonly [x: number, y: number, z: number];
export type Point2 = readonly [x: number, y: number];

export interface Camera {
  /** Radians around the vertical axis; 0 looks at the chart from the front. */
  yaw: number;
  /** Radians above the floor. */
  pitch: number;
  distance: number;
}

/** The size of a picture's drawing area, in the 4:3 shape of the reserved scene space. */
export const FRAME = { width: 640, height: 480 } as const;

/** The bars stand against the back plane and the line lies on it, so both read true on its grid. */
export const CHART = { width: 4, height: 2.4, front: -0.6, back: 0.3, max: 200 } as const;
export const TICKS = [0, 50, 100, 150, 200] as const;

export const CENTER: Point3 = [CHART.width / 2, 1.05, 0];
/** In units of the drawing area. */
export const FOCAL_LENGTH = 1000;

export const heightOf = (visits: number): number => (visits / CHART.max) * CHART.height;
export const monthX = (index: number): number => ((index + 0.5) / SAMPLE_ROWS.length) * CHART.width;

export function project(camera: Camera, [x, y, z]: Point3): Point2 {
  const [dx, dy, dz] = [x - CENTER[0], y - CENTER[1], z - CENTER[2]];
  const across = dx * Math.cos(camera.yaw) - dz * Math.sin(camera.yaw);
  const away = dx * Math.sin(camera.yaw) + dz * Math.cos(camera.yaw);
  const up = dy * Math.cos(camera.pitch) + away * Math.sin(camera.pitch);
  const depth = away * Math.cos(camera.pitch) - dy * Math.sin(camera.pitch);
  const scale = FOCAL_LENGTH / (camera.distance + depth);
  const round = (value: number) => Math.round(value * 10) / 10;
  return [round(FRAME.width / 2 + across * scale), round(FRAME.height / 2 - up * scale)];
}

export interface Face {
  side: "front" | "side" | "top";
  points: Point2[];
}

/** A bar's faces that the camera sees. Corners run clockwise as seen from outside the bar. */
export function barFaces(camera: Camera, index: number, visits: number): Face[] {
  const [x0, x1] = [monthX(index) - 0.3, monthX(index) + 0.3];
  const [z0, z1] = [CHART.back - 0.6, CHART.back];
  const h = heightOf(visits);
  const faces: [Face["side"], Point3[]][] = [
    [
      "front",
      [
        [x0, 0, z0],
        [x0, h, z0],
        [x1, h, z0],
        [x1, 0, z0],
      ],
    ],
    [
      "side",
      [
        [x1, 0, z0],
        [x1, h, z0],
        [x1, h, z1],
        [x1, 0, z1],
      ],
    ],
    [
      "side",
      [
        [x0, 0, z1],
        [x0, h, z1],
        [x0, h, z0],
        [x0, 0, z0],
      ],
    ],
    [
      "top",
      [
        [x0, h, z0],
        [x0, h, z1],
        [x1, h, z1],
        [x1, h, z0],
      ],
    ],
  ];
  return faces
    .map(([side, corners]) => ({ side, points: corners.map((corner) => project(camera, corner)) }))
    .filter(({ points }) => signedArea(points) > 1);
}

/** Positive for corners that run clockwise on the screen, where y points down. */
function signedArea(points: Point2[]): number {
  return points.reduce((sum, [x, y], index) => {
    const [nextX, nextY] = points[(index + 1) % points.length] ?? [x, y];
    return sum + (x * nextY - nextX * y) / 2;
  }, 0);
}
