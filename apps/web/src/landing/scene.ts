import { createChart3d, MARCH_POINT, MIRA_POINT } from "./chart3d";
import { CHART, FRAME, heightOf, monthX, project, TICKS } from "./perspective";
import type { Camera, Point3 } from "./perspective";
import { MARCH, SAMPLE_ROWS } from "./sample";
import { framedProgress, pinnedProgress, storyAt } from "./story";
import type { Story } from "./story";

/** Wide and tall enough for the scene to stay beside the text; otherwise it sits in the frames. */
const PINNED = "(min-width: 900px) and (min-height: 600px)";
const TOUCH = "(pointer: coarse)";
const FINE_POINTER = "(hover: hover) and (pointer: fine)";
/** How far the pointer turns the view, in radians. */
const TILT = { yaw: 0.06, pitch: 0.03 };
/** The opening's points stop drifting where this many frames take longer than this on average. */
const DRIFT_CHECK = { frames: 60, slowestMs: 25 };

function element(className: string, text = ""): HTMLElement {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
}

interface Label {
  node: HTMLElement;
  point: Point3;
  shown: (story: Story) => number;
}

/** The chart's text, as HTML above the canvas so that it stays sharp and never shrinks with it. */
function createLabels(): Label[] {
  const tooltip = element("scene-tooltip");
  tooltip.append(element("", MARCH.month), element("scene-value", `${MARCH.visits} visits`));
  const label = (node: HTMLElement, point: Point3, shown: Label["shown"]) => ({
    node,
    point,
    shown,
  });
  return [
    ...TICKS.map((tick) =>
      label(
        element("scene-tick", String(tick)),
        [-0.12, heightOf(tick), CHART.back],
        (story) => story.labels,
      ),
    ),
    ...SAMPLE_ROWS.map(({ month }, index) =>
      label(
        element("scene-month", month.slice(0, 3)),
        [monthX(index), 0, CHART.front],
        (story) => story.labels,
      ),
    ),
    label(tooltip, MARCH_POINT, (story) => story.tooltip),
    label(element("scene-name scene-mira", "Mira"), MIRA_POINT, (story) => story.mira),
    label(element("scene-name scene-dev", "Dev"), MARCH_POINT, (story) => story.dev),
    // The number appears once the pin has landed.
    label(element("scene-pin", "1"), MARCH_POINT, (story) => (story.pin === 1 ? 1 : 0)),
  ];
}

/**
 * Puts the live scene in place of the still pictures. Returns how to take it away again, which
 * also happens by itself when the browser drops the WebGL context. Throws without WebGL.
 */
export function startScene(): () => void {
  const main = document.querySelector<HTMLElement>(".landing main");
  const header = document.querySelector<HTMLElement>(".landing-header");
  // The hero has the live wall; the scene takes over in the chapters after it.
  const chapters = document.querySelector<HTMLElement>(".landing-story");
  if (main === null || header === null || chapters === null) return () => undefined;
  const sections = [...main.querySelectorAll<HTMLElement>("section")];
  const frames = [...chapters.querySelectorAll<HTMLElement>(".landing-scene")];

  const tokens = getComputedStyle(document.documentElement);
  const chart = createChart3d((name) => tokens.getPropertyValue(name).trim());
  const labels = createLabels();
  // Everything in it is also in the page's text.
  const stage = element("scene-stage");
  stage.setAttribute("aria-hidden", "true");
  stage.append(chart.canvas, ...labels.map(({ node }) => node));
  const track = element("scene-track");
  const pinnedPlace = element("landing-columns scene-pinned");
  track.append(pinnedPlace);

  const pinned = matchMedia(PINNED);
  const touch = matchMedia(TOUCH);
  const finePointer = matchMedia(FINE_POINTER);
  const pointer = { x: 0, y: 0 };
  const tilt = { x: 0, y: 0 };
  let size = "";
  let request = 0;
  // The drift's own clock, which stands still while the scene rests.
  let drifted = 0;
  let lastFrame: number | undefined;
  let measured = { frames: 0, ms: 0 };
  let strained = false;

  /** Puts the stage where the current layout wants it, and says how far the story is. */
  function place(): Story {
    let home: HTMLElement = pinnedPlace;
    let story: Story;
    if (pinned.matches) {
      if (!track.isConnected) chapters?.append(track);
      const tops = sections.map((section) => section.getBoundingClientRect().top);
      story = storyAt(pinnedProgress(tops, header?.offsetHeight ?? 0));
    } else {
      track.remove();
      const spans = [...sections.slice(0, 1), ...frames].map((part) =>
        part.getBoundingClientRect(),
      );
      const { frame, progress } = framedProgress(
        spans,
        window.innerHeight,
        header?.offsetHeight ?? 0,
      );
      // While only the hero is in view, the scene waits in the first chapter.
      home = frames[Math.max(frame, 1) - 1] ?? pinnedPlace;
      story = storyAt(progress, 0.4);
    }
    chapters?.classList.toggle("landing-pinned", pinned.matches);
    if (stage.parentElement !== home) home.append(stage);
    return story;
  }

  function resize(): void {
    const { clientWidth, clientHeight } = stage;
    // A phone, also a wide one on its side, draws fewer pixels; the labels stay sharp as HTML.
    const phone = touch.matches && !pinned.matches;
    const ratio = Math.min(window.devicePixelRatio, phone ? 1 : 1.5);
    const next = [clientWidth, clientHeight, ratio].join();
    if (next === size) return;
    size = next;
    chart.resize(clientWidth, clientHeight, ratio);
  }

  function showLabels(story: Story, camera: Camera): void {
    const scale = stage.clientWidth / FRAME.width;
    stage.style.setProperty("--scene-scale", scale.toFixed(3));
    for (const { node, point, shown } of labels) {
      const opacity = shown(story);
      node.hidden = opacity === 0;
      if (node.hidden) continue;
      const [x, y] = project(camera, point);
      node.style.opacity = opacity.toFixed(3);
      node.style.translate = `${(x * scale).toFixed(1)}px ${(y * scale).toFixed(1)}px`;
    }
  }

  /** Moves the drift's clock on, and gives the drift up where the browser cannot keep up with it. */
  function drift(now: number): void {
    if (lastFrame !== undefined) {
      const passed = now - lastFrame;
      drifted += passed / 1000;
      measured = { frames: measured.frames + 1, ms: measured.ms + passed };
      if (measured.frames === DRIFT_CHECK.frames) {
        strained = measured.ms / measured.frames > DRIFT_CHECK.slowestMs;
        measured = { frames: 0, ms: 0 };
      }
    }
    lastFrame = now;
  }

  function rest(): void {
    lastFrame = undefined;
    measured = { frames: 0, ms: 0 };
  }

  function draw(now: number): void {
    request = 0;
    if (document.hidden) return;
    const story = place();
    const { top, bottom } = stage.getBoundingClientRect();
    const outOfView = bottom <= (header?.offsetHeight ?? 0) || top >= window.innerHeight;
    // The first frame is drawn all the same, so that the scene is ready when it comes into view.
    if (outOfView && size !== "") {
      rest();
      return;
    }
    resize();

    const [aimX, aimY] = finePointer.matches ? [pointer.x, pointer.y] : [0, 0];
    tilt.x += (aimX - tilt.x) * 0.08;
    tilt.y += (aimY - tilt.y) * 0.08;
    const turning = Math.abs(aimX - tilt.x) + Math.abs(aimY - tilt.y) > 0.002;
    if (!turning) [tilt.x, tilt.y] = [aimX, aimY];
    const camera: Camera = {
      ...story.camera,
      yaw: story.camera.yaw + tilt.x * TILT.yaw,
      pitch: story.camera.pitch + tilt.y * TILT.pitch,
    };
    const drifting = story.gather < 1 && !strained;
    if (drifting) drift(now);
    else rest();
    chart.render({ ...story, camera }, drifted);
    showLabels(story, camera);
    // Only the opening's points move by themselves.
    if (turning || drifting) wake();
  }

  function wake(): void {
    if (request === 0 && !document.hidden) request = requestAnimationFrame(draw);
  }

  const listening = new AbortController();
  const { signal } = listening;
  function stop(): void {
    listening.abort();
    cancelAnimationFrame(request);
    stage.remove();
    track.remove();
    chapters?.classList.remove("landing-pinned");
    chart.dispose();
  }

  window.addEventListener("scroll", wake, { signal, passive: true });
  window.addEventListener("resize", wake, { signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      // The time in a hidden tab is not a slow frame.
      rest();
      wake();
    },
    { signal },
  );
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!finePointer.matches) return;
      pointer.x = (event.clientX / window.innerWidth) * 2 - 1;
      pointer.y = (event.clientY / window.innerHeight) * 2 - 1;
      wake();
    },
    { signal, passive: true },
  );
  chart.canvas.addEventListener("webglcontextlost", stop, { signal });
  draw(performance.now());
  return stop;
}
