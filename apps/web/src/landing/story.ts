import { CHART, heightOf, monthX } from "./perspective";
import type { Camera, Point3 } from "./perspective";
import { MARCH, SAMPLE_ROWS } from "./sample";

// The scroll story as a function of its progress: 0 is the hero, 1 the import chapter, then
// collaborate, annotate, and the closing section at 4. At a whole number the scene is settled and
// looks like that chapter's still picture. Nothing here remembers earlier progress, so scrolling
// back, resizing, and jumping to a chapter always lead to the same scene.

/** The view of each settled chapter. */
export const CAMERAS = [
  { yaw: 0.5, pitch: 0.5, distance: 9 },
  { yaw: 0.42, pitch: 0.3, distance: 8.6 },
  { yaw: 0.26, pitch: 0.22, distance: 8.3 },
  { yaw: -0.26, pitch: 0.22, distance: 8.3 },
  { yaw: 0, pitch: 0.06, distance: 8 },
] as const satisfies readonly Camera[];

export const LAST_CHAPTER = CAMERAS.length - 1;
export const MARCH_INDEX = SAMPLE_ROWS.indexOf(MARCH);
const DOTS_PER_ROW = 5;
const FADED_BARS = 0.12;

/** The hero's data points, floating above the grid: five for each row, in row order. */
export const OPENING_DOTS: readonly Point3[] = SAMPLE_ROWS.flatMap(({ visits }, column) =>
  Array.from({ length: DOTS_PER_ROW }, (_, step): Point3 => {
    const drift = Math.sin(column * 2.1 + step * 1.7);
    return [
      monthX(column) + drift * 0.32,
      heightOf(visits) * (0.35 + step * 0.17) + 0.25,
      Math.cos(column * 1.3 + step * 2.4) * 0.6,
    ];
  }),
);

/** Where the same points end up: stacked in the place of their row's bar. */
export const GATHERED_DOTS: readonly Point3[] = SAMPLE_ROWS.flatMap(({ visits }, column) =>
  Array.from({ length: DOTS_PER_ROW }, (_, step): Point3 => [
    monthX(column),
    (heightOf(visits) * (step + 0.5)) / DOTS_PER_ROW,
    CHART.back - 0.3,
  ]),
);

export const OPENING_GRID: readonly (readonly [from: Point3, to: Point3])[] = [
  ...[-1, -0.4, 0.2, 0.8, 1.4].map(
    (z) =>
      [
        [-0.25, 0, z],
        [4.25, 0, z],
      ] as const,
  ),
  ...[-0.25, 0.65, 1.55, 2.45, 3.35, 4.25].map(
    (x) =>
      [
        [x, 0, -1],
        [x, 0, 1.4],
      ] as const,
  ),
];

/** Every part runs from 0, absent, to 1, complete. */
export interface Story {
  camera: Camera;
  /** The points' way from the opening to their bars. */
  gather: number;
  /** The height of the bars. */
  grow: number;
  /** The chart's planes and grid, in place of the opening grid. */
  chart: number;
  labels: number;
  /** The opacity of the bars. */
  bars: number;
  /** How far the line is drawn, from January to April. */
  line: number;
  mira: number;
  dev: number;
  tooltip: number;
  pin: number;
}

export const mix = (from: number, to: number, amount: number): number =>
  from + (to - from) * amount;

const clamp = (value: number, max = 1): number => Math.min(Math.max(value, 0), max);

/** 0 before `start`, 1 after `end`, and eased in between. */
function ramp(progress: number, start: number, end: number): number {
  const x = clamp((progress - start) / (end - start));
  return x * x * (3 - 2 * x);
}

/** The part of the way to the next chapter in which the camera moves. */
const CAMERA_MOVES = [
  [0.1, 0.8],
  [0.2, 0.5],
  [0.35, 0.75],
  [0.35, 0.95],
] as const;

/** `reach` below 1 shortens the camera's moves; they still end at the same views. */
export function storyAt(progress: number, reach = 1): Story {
  const t = clamp(progress, LAST_CHAPTER);
  // A whole number is the end of the move to that chapter; only the opening has none before it.
  const chapter = Math.max(Math.ceil(t) - 1, 0);
  const from = CAMERAS[chapter] ?? CAMERAS[0];
  const to = CAMERAS[chapter + 1] ?? from;
  const [start, end] = CAMERA_MOVES[chapter] ?? [0, 1];
  const moved = 1 - (t === 0 ? 1 : reach) * (1 - ramp(t - chapter, start, end));
  const during = (inStart: number, inEnd: number, outStart: number, outEnd: number) =>
    ramp(t, inStart, inEnd) * (1 - ramp(t, outStart, outEnd));
  return {
    camera: {
      yaw: mix(from.yaw, to.yaw, moved),
      pitch: mix(from.pitch, to.pitch, moved),
      distance: mix(from.distance, to.distance, moved),
    },
    gather: ramp(t, 0.08, 0.5),
    grow: ramp(t, 0.42, 0.78),
    chart: ramp(t, 0.3, 0.6),
    labels: ramp(t, 0.8, 0.95),
    bars: 1 - (1 - FADED_BARS) * ramp(t, 1.45, 1.7) - FADED_BARS * during(2.35, 2.6, 3.5, 3.8),
    line: ramp(t, 1.5, 1.8),
    mira: during(1.3, 1.45, 2.2, 2.4),
    dev: during(1.8, 1.88, 2.2, 2.4),
    tooltip: during(1.88, 1.96, 2.1, 2.25),
    pin: during(2.75, 2.95, 3.2, 3.4),
  };
}

/**
 * Progress of a scene that stays in place while the chapters scroll by. A chapter is settled when
 * its top is at the bottom edge of the header, where links to it lead.
 */
export function pinnedProgress(tops: readonly number[], header: number): number {
  const next = tops.findIndex((top) => top > header);
  if (next === 0) return 0;
  if (next === -1) return tops.length - 1;
  const [before, after] = [tops[next - 1] ?? 0, tops[next] ?? 0];
  return next - 1 + (header - before) / (after - before);
}

export interface Span {
  top: number;
  height: number;
}

/**
 * The chapter frame that holds the scene, and its progress: the last one that has come into view.
 * It is settled once it reaches the middle of the space below the header; the hero does not move
 * with scrolling.
 */
export function framedProgress(
  frames: readonly Span[],
  windowHeight: number,
  header: number,
): { frame: number; progress: number } {
  const frame = Math.max(
    frames.findLastIndex(({ top }) => top < windowHeight),
    0,
  );
  const { top, height } = frames[frame] ?? { top: 0, height: 0 };
  if (frame === 0) return { frame, progress: 0 };
  const settledTop = (header + windowHeight - height) / 2;
  const way = (windowHeight - top) / (windowHeight - settledTop);
  return { frame, progress: frame - 1 + clamp(way) };
}
