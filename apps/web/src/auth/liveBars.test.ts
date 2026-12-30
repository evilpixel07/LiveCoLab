import { describe, expect, it } from "vitest";
import { advance, createWorld, settle, slump, typed } from "./liveBars";
import type { View, World } from "./liveBars";

const view: View = { count: 24, first: 8 };

/** Runs the wall for some time at 60 frames a second, from `start` milliseconds. */
function run(world: World, start: number, ms: number, paused = false) {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let now = start; now < start + ms; now += 16)
    advance(world, view, now, 0.016, paused, random);
}

describe("live bars", () => {
  it("lets each scripted person move bars the form does not cover, and color them", () => {
    const world = createWorld();
    run(world, 1000, 15_000);
    const owners = world.bars.map(({ owner }) => owner);
    expect(new Set(owners.slice(view.first))).toEqual(new Set(["mira", "dev", "ada", null]));
    expect(owners.slice(0, view.first).every((owner) => owner === null)).toBe(true);
    for (const { height } of world.bars) {
      expect(height).toBeGreaterThan(0);
      expect(height).toBeLessThan(1.3);
    }
  });

  it("moves the visitor one bar on for each key and wraps at the end", () => {
    const world = createWorld();
    world.you.bar = 22;
    typed(world, view);
    typed(world, view);
    expect(world.you.bar).toBe(view.first);
    expect(world.bars[23]?.owner).toBe("you");
    expect(world.bars[view.first]?.owner).toBe("you");
  });

  it("keeps only the visitor's last bars in their color", () => {
    const world = createWorld();
    for (let key = 0; key < 40; key += 1) typed(world, view);
    expect(world.bars.filter(({ owner }) => owner === "you")).toHaveLength(8);
  });

  it("raises the bar under the visitor's pointer to the pointer", () => {
    const world = createWorld();
    world.pointer = { x: 20.5 / 24, y: 0.9 };
    run(world, 1000, 1500, true);
    expect(world.bars[20]).toMatchObject({ owner: "you" });
    expect(world.bars[20]?.height).toBeCloseTo(0.9, 1);
  });

  it("slumps after an error, then comes back to where it was", () => {
    const world = createWorld();
    const before = world.bars.map(({ target }) => target);
    slump(world, 1000);
    run(world, 1000, 400, true);
    expect(world.bars[10]?.height).toBeLessThan(0.2);
    run(world, 1500, 2500, true);
    world.bars.forEach(({ height }, index) => expect(height).toBeCloseTo(before[index] ?? 0, 1));
  });

  it("stands still while paused, and settles everyone on a bar of their own", () => {
    const world = createWorld();
    const people = world.people.map(({ x, y }) => [x, y]);
    run(world, 1000, 3000, true);
    expect(world.people.map(({ x, y }) => [x, y])).toEqual(people);

    for (const shown of [view, { count: 12, first: 0 }]) {
      settle(world, shown);
      const bars = [...world.people.map(({ bar }) => bar), world.you.bar];
      expect(new Set(bars).size).toBe(4);
      for (const bar of bars) {
        expect(bar).toBeGreaterThanOrEqual(shown.first);
        expect(bar).toBeLessThan(shown.count);
      }
    }
  });
});
