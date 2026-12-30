import { MAX_BARS, createWorld, settle } from "../live/liveBars";
import type { World } from "../live/liveBars";

/** The hero's wall with everyone on a bar: its still picture, and where the live one starts. */
export function openingWorld(): World {
  const world = createWorld();
  settle(world, { count: MAX_BARS, first: 0 });
  return world;
}
