import type { PresenceCursorPayload } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { axisKinds, chartPointAt, pixelAt, type PixelConverter } from "./cursorPosition";
import { initialsOf } from "./PresenceAvatars";
import { PresenceStore } from "./presenceStore";

const CHART = "6f1d1c8e-8f43-4a5e-9a51-2b4b1e0f6a10";
const OTHER_CHART = "0b9c1e57-5d0e-4c2f-8e7a-41c1d7a9e3b2";
const SELF = "1d6f9a8e-3c2b-4e1a-9f0d-7b5c4a3e2d1f";
const ANA = "2a7e8b9c-4d3e-4f2a-8b1c-6d5e4f3a2b1c";
const BEN = "3b8f9c0d-5e4f-4a3b-9c2d-7e6f5a4b3c2d";

const user = (userId: string, name: string, color = 1) => ({ userId, name, color });

/** A store on a fake clock: `tick` moves time on and runs the timers that came due. */
function setup() {
  let time = 1000;
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const sent: { payload: PresenceCursorPayload; reliable: boolean }[] = [];
  const times: number[] = [];
  const store = new PresenceStore({
    chartId: CHART,
    selfId: SELF,
    send: (payload, reliable) => {
      sent.push({ payload, reliable });
      times.push(time);
    },
    now: () => time,
    setTimer: (run, ms) => {
      const timer = { at: time + ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  const tick = (ms: number) => {
    time += ms;
    for (const timer of timers.splice(0)) {
      if (timer.cancelled) continue;
      if (timer.at <= time) timer.run();
      else timers.push(timer);
    }
  };
  return { store, sent, times, tick };
}

describe("PresenceStore", () => {
  it("lists the others on this chart, never this viewer, and tells its listeners", () => {
    const { store } = setup();
    let told = 0;
    store.subscribeUsers(() => (told += 1));

    store.applyState({
      chartId: CHART,
      users: [user(ANA, "Ana"), user(SELF, "Me"), user(BEN, "Ben", 3)],
    });
    expect(store.getUsers()).toEqual([user(ANA, "Ana"), user(BEN, "Ben", 3)]);
    expect(told).toBe(1);

    // Another chart's list, and one that does not fit, change nothing.
    store.applyState({ chartId: OTHER_CHART, users: [] });
    store.applyState({ chartId: CHART, users: [{ userId: ANA }] });
    expect(store.getUsers()).toHaveLength(2);
    expect(told).toBe(1);
  });

  it("places the others' cursors, hides one on null, and drops those who left", () => {
    const { store } = setup();
    store.applyState({ chartId: CHART, users: [user(ANA, "Ana"), user(BEN, "Ben", 3)] });

    store.applyCursor({ chartId: CHART, userId: ANA, x: 1.25, y: 40 });
    store.applyCursor({ chartId: CHART, userId: BEN, x: 2, y: 10 });
    store.applyCursor({ chartId: CHART, userId: SELF, x: 0, y: 0 });
    store.applyCursor({ chartId: OTHER_CHART, userId: ANA, x: 9, y: 9 });
    expect(store.getCursors()).toEqual([
      { ...user(ANA, "Ana"), x: 1.25, y: 40 },
      { ...user(BEN, "Ben", 3), x: 2, y: 10 },
    ]);

    store.applyCursor({ chartId: CHART, userId: BEN, x: null, y: null });
    expect(store.getCursors().map((cursor) => cursor.name)).toEqual(["Ana"]);

    store.applyState({ chartId: CHART, users: [user(BEN, "Ben", 3)] });
    expect(store.getCursors()).toEqual([]);
    // Ana coming back does not bring her old cursor back.
    store.applyState({ chartId: CHART, users: [user(ANA, "Ana")] });
    expect(store.getCursors()).toEqual([]);
  });

  it("forgets everyone when the connection drops", () => {
    const { store } = setup();
    store.applyState({ chartId: CHART, users: [user(ANA, "Ana")] });
    store.applyCursor({ chartId: CHART, userId: ANA, x: 1, y: 1 });

    store.clear();

    expect(store.getUsers()).toEqual([]);
    expect(store.getCursors()).toEqual([]);
  });

  it("sends this viewer's cursor at most once per 50 ms, always the last position", () => {
    const { store, sent, times, tick } = setup();
    store.applyState({ chartId: CHART, users: [user(ANA, "Ana")] });

    store.move({ x: 1, y: 1 });
    store.move({ x: 2, y: 2 });
    tick(20);
    store.move({ x: 3, y: 3 });
    expect(sent.map(({ payload }) => payload)).toEqual([{ chartId: CHART, x: 1, y: 1 }]);

    tick(30);
    expect(sent.map(({ payload }) => payload.x)).toEqual([1, 3]);
    expect(sent.every(({ reliable }) => !reliable)).toBe(true);

    // A second of moves every 10 ms: 20 a second, never two within 50 ms.
    tick(50);
    const first = sent.length;
    for (let at = 0; at < 100; at += 1) {
      store.move({ x: at, y: 0 });
      tick(10);
    }
    // From the first move to the last tick is 1000 ms, a send at each end and every 50 ms between.
    expect(sent.length - first).toBe(21);
    const gaps = times.slice(1).map((at, index) => at - (times[index] ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(50);
    expect(sent.at(-1)?.payload.x).toBe(99);
  });

  it("hides the cursor once, reliably, dropping a move still waiting", () => {
    const { store, sent, tick } = setup();
    store.applyState({ chartId: CHART, users: [user(ANA, "Ana")] });

    store.move(null);
    expect(sent).toEqual([]);

    store.move({ x: 1, y: 1 });
    store.move({ x: 2, y: 2 });
    store.move(null);
    store.move(null);
    tick(100);
    expect(sent).toEqual([
      { payload: { chartId: CHART, x: 1, y: 1 }, reliable: false },
      { payload: { chartId: CHART, x: null, y: null }, reliable: true },
    ]);
  });

  it("sends nothing while nobody else is on the chart", () => {
    const { store, sent, tick } = setup();
    store.move({ x: 1, y: 1 });
    tick(100);
    store.move(null);
    expect(sent).toEqual([]);
  });
});

/** A plot from (50, 20) to (450, 320): x lists 4 categories, 100 px each; y runs 0 to 300 upward. */
const plot: PixelConverter = {
  convertToPixel: (finder, value) => ("xAxisIndex" in finder ? 100 + value * 100 : 320 - value),
  convertFromPixel: (finder, pixel) =>
    "xAxisIndex" in finder ? Math.round((pixel - 100) / 100) : 320 - pixel,
  containPixel: (_, [x = 0, y = 0]) => x >= 50 && x <= 450 && y >= 20 && y <= 320,
};
const kinds = { x: "category", y: "value" } as const;

describe("cursor positions", () => {
  it("reads the axis kinds of a drawing", () => {
    expect(axisKinds({ xAxis: { type: "category" }, yAxis: [{ type: "value" }] })).toEqual(kinds);
    expect(axisKinds({ xAxis: { type: "value" }, yAxis: { type: "category" } })).toEqual({
      x: "value",
      y: "category",
    });
    expect(axisKinds({})).toBeNull();
  });

  it("gives a category's index plus the fraction of its band, and a value on a number axis", () => {
    expect(chartPointAt(plot, kinds, { x: 225, y: 120 })).toEqual({ x: 1.25, y: 200 });
    expect(chartPointAt(plot, kinds, { x: 60, y: 300 })).toEqual({ x: -0.4, y: 20 });
    expect(chartPointAt(plot, kinds, { x: 10, y: 120 })).toBeNull();
  });

  it("places a point back on the plot, and nowhere when it is out of view", () => {
    expect(pixelAt(plot, kinds, { x: 1.25, y: 200 })).toEqual({ x: 225, y: 120 });
    expect(pixelAt(plot, kinds, { x: 3.4, y: 0 })).toEqual({ x: 440, y: 320 });
    expect(pixelAt(plot, kinds, { x: 6, y: 200 })).toBeNull();
  });
});

describe("initialsOf", () => {
  it("takes the first and last words' first letters", () => {
    expect(initialsOf("ana maria lopez")).toBe("AL");
    expect(initialsOf("  Ben ")).toBe("B");
    expect(initialsOf("Émile Zola")).toBe("ÉZ");
  });
});
