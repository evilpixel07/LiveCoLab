import { describe, expect, it } from "vitest";
import { aim, at, createView } from "./chart3d";
import { CHART, FRAME, heightOf, monthX, project } from "./perspective";
import type { Point3 } from "./perspective";
import { CAMERAS, framedProgress, LAST_CHAPTER, pinnedProgress, storyAt } from "./story";

const steps = Array.from({ length: LAST_CHAPTER * 100 + 1 }, (_, index) => index / 100);

describe("scroll story", () => {
  it("settles into each chapter's still picture", () => {
    for (const [chapter, camera] of CAMERAS.entries()) {
      for (const reach of [1, 0.4]) {
        const settled = storyAt(chapter, reach).camera;
        expect(settled.yaw).toBeCloseTo(camera.yaw);
        expect(settled.pitch).toBeCloseTo(camera.pitch);
        expect(settled.distance).toBeCloseTo(camera.distance);
      }
    }
    expect(storyAt(0)).toMatchObject({ gather: 0, grow: 0, chart: 0, labels: 0, line: 0 });
    expect(storyAt(1)).toMatchObject({ grow: 1, chart: 1, labels: 1, bars: 1, line: 0, mira: 0 });
    expect(storyAt(2)).toMatchObject({ line: 1, mira: 1, dev: 1, tooltip: 1, pin: 0 });
    expect(storyAt(2).bars).toBeCloseTo(0.12);
    expect(storyAt(3)).toMatchObject({ line: 1, mira: 0, dev: 0, tooltip: 0, pin: 1 });
    expect(storyAt(3).bars).toBeCloseTo(0);
    expect(storyAt(4)).toMatchObject({ line: 1, pin: 0 });
    expect(storyAt(4).bars).toBeCloseTo(0.12);
  });

  it("is the same for the same progress, forward, backward, and after a jump", () => {
    const forward = steps.map((step) => storyAt(step));
    const backward = [...steps].reverse().map((step) => storyAt(step));
    expect(backward.reverse()).toEqual(forward);
    expect(storyAt(-3)).toEqual(storyAt(0));
    expect(storyAt(9)).toEqual(storyAt(LAST_CHAPTER));
  });

  it("finishes each step before the one that needs it", () => {
    for (const story of steps.map((step) => storyAt(step))) {
      if (story.labels > 0) expect(story.grow).toBe(1);
      if (story.line > 0) expect(story.labels).toBe(1);
      if (story.dev > 0 || story.tooltip > 0 || story.pin > 0) expect(story.line).toBe(1);
      expect(story.tooltip > 0 && story.pin > 0).toBe(false);
    }
  });

  it("moves without jumps", () => {
    for (const step of steps.slice(1)) {
      const [before, after] = [storyAt(step - 0.01), storyAt(step)];
      expect(Math.abs(after.camera.yaw - before.camera.yaw)).toBeLessThan(0.03);
      expect(Math.abs(after.bars - before.bars)).toBeLessThan(0.1);
    }
  });
});

describe("progress from the scroll position", () => {
  it("settles a pinned chapter where links to it lead", () => {
    const sections = [64, 800, 1600, 2400, 3200];
    const scrolled = (by: number) =>
      pinnedProgress(
        sections.map((top) => top - by),
        64,
      );
    expect(sections.map((top) => scrolled(top - 64))).toEqual([0, 1, 2, 3, 4]);
    expect(scrolled(1136)).toBeCloseTo(1.5);
    // Overscroll at either end.
    expect(scrolled(-50)).toBe(0);
    expect(scrolled(9000)).toBe(4);
  });

  it("gives the scene to the frame that came into view last, settled in the middle", () => {
    const frames = [400, 1200, 2000].map((top) => ({ top, height: 240 }));
    const scrolled = (by: number) =>
      framedProgress(
        frames.map(({ top, height }) => ({ top: top - by, height })),
        640,
        64,
      );
    expect(scrolled(0)).toEqual({ frame: 0, progress: 0 });
    expect(scrolled(500)).toEqual({ frame: 0, progress: 0 });
    expect(scrolled(968)).toEqual({ frame: 1, progress: 1 });
    expect(scrolled(1300)).toEqual({ frame: 1, progress: 1 });
    expect(scrolled(764).progress).toBeCloseTo(0.5);
    expect(scrolled(5000)).toEqual({ frame: 2, progress: 2 });
  });
});

it("looks at the chart just as the still pictures and the labels do", () => {
  const view = createView();
  const points: Point3[] = [
    [0, 0, CHART.front],
    [CHART.width, CHART.height, CHART.back],
    [monthX(2), heightOf(170), CHART.back],
  ];
  for (const camera of CAMERAS) {
    aim(view, camera);
    view.updateMatrixWorld();
    for (const point of points) {
      const seen = at(point).project(view);
      const [x, y] = project(camera, point);
      expect(((seen.x + 1) / 2) * FRAME.width).toBeCloseTo(x, 0);
      expect(((1 - seen.y) / 2) * FRAME.height).toBeCloseTo(y, 0);
    }
  }
});
