import { describe, expect, it } from "vitest";
import {
  PRESENCE_COLOR_COUNT,
  presenceColor,
  presenceCursorPayloadSchema,
  presenceStatePayloadSchema,
} from "./presence.js";

const CHART = "6f1d1c8e-8f43-4a5e-9a51-2b4b1e0f6a10";

describe("presenceColor", () => {
  it("gives each person one of the five colors, the same every time", () => {
    const ids = Array.from(
      { length: 200 },
      (_, at) => `00000000-0000-4000-8000-${String(at).padStart(12, "0")}`,
    );
    const colors = ids.map(presenceColor);
    expect(
      colors.every(
        (color) => Number.isInteger(color) && color >= 0 && color < PRESENCE_COLOR_COUNT,
      ),
    ).toBe(true);
    expect(ids.map(presenceColor)).toEqual(colors);
    // Spread over every color, not bunched on one.
    expect(new Set(colors).size).toBe(PRESENCE_COLOR_COUNT);
  });
});

describe("presence payloads", () => {
  it("takes a cursor as two numbers or two nulls, and nothing else", () => {
    expect(presenceCursorPayloadSchema.safeParse({ chartId: CHART, x: 1.5, y: -2 }).success).toBe(
      true,
    );
    expect(
      presenceCursorPayloadSchema.safeParse({ chartId: CHART, x: null, y: null }).success,
    ).toBe(true);
    for (const payload of [
      { chartId: CHART, x: 1, y: null },
      { chartId: CHART, x: Infinity, y: 1 },
      { chartId: CHART, x: Number.NaN, y: 1 },
      { chartId: CHART, x: 1, y: 1, name: "Ana" },
      { chartId: "chart", x: 1, y: 1 },
    ]) {
      expect(presenceCursorPayloadSchema.safeParse(payload).success).toBe(false);
    }
  });

  it("checks the list's colors", () => {
    const users = [{ userId: CHART, name: "Ana", color: PRESENCE_COLOR_COUNT }];
    expect(presenceStatePayloadSchema.safeParse({ chartId: CHART, users }).success).toBe(false);
  });
});
