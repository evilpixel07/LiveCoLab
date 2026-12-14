import { describe, expect, it } from "vitest";
import { positionAfter, positionBetween } from "./positions.js";

/** The 12-digit keys new datasets start with: 000000001000, 000000002000, … */
const key = (n: number) => String(n * 1000).padStart(12, "0");

describe("row position keys", () => {
  it("finds a key strictly between two neighbors in text order", () => {
    const cases: [string, string | null][] = [
      [key(1), key(2)],
      ["", key(1)],
      [key(4), null],
      ["", null],
      ["1", "2"],
      ["19", "2"],
      ["1", "11"],
      ["0000000010005", "000000001001"],
    ];
    for (const [before, after] of cases) {
      const between = positionBetween(before, after);
      expect(between > before, `${before} < ${between}`).toBe(true);
      if (after !== null) expect(between < after, `${between} < ${after}`).toBe(true);
      expect(between.endsWith("0"), between).toBe(false);
    }
  });

  it("keeps finding keys when inserting repeatedly at the same place", () => {
    const low = key(1);
    let high = key(2);
    // Always just after `low`: each new key lies between `low` and the previous new key.
    for (let i = 0; i < 200; i += 1) {
      const next = positionBetween(low, high);
      expect(next > low && next < high).toBe(true);
      high = next;
    }
    // And always just before `high`.
    let floor = key(1);
    for (let i = 0; i < 200; i += 1) {
      const next = positionBetween(floor, key(2));
      expect(next > floor && next < key(2)).toBe(true);
      floor = next;
    }
  });

  it("places a row after the last one, or first in an empty dataset", () => {
    expect(positionAfter(key(4)) > key(4)).toBe(true);
    expect(positionAfter(null)).toBe("5");
  });

  it("refuses neighbors that are out of order", () => {
    expect(() => positionBetween(key(2), key(1))).toThrow(RangeError);
    expect(() => positionBetween(key(1), key(1))).toThrow(RangeError);
  });
});
