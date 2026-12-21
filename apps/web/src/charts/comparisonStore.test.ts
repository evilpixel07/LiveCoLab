import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComparisonStore, loadComparison, type ComparisonAnswer } from "./comparisonStore";

const A = randomUUID();
const B = randomUUID();

function ready(datasetId: string, revision: number): ComparisonAnswer {
  return {
    ok: true,
    comparison: {
      status: "ok",
      datasetId,
      name: "Budget",
      revision,
      output: { ok: true, columns: [], rows: [] },
    },
  };
}

function setup() {
  const loads: ((answer: ComparisonAnswer) => void)[] = [];
  const timers = new Set<() => void>();
  const store = new ComparisonStore(
    () => new Promise((resolve) => loads.push(resolve)),
    (task) => {
      timers.add(task);
      return () => timers.delete(task);
    },
  );
  return {
    store,
    loads,
    timers,
    async answer(answer: ComparisonAnswer) {
      const load = loads.at(-1);
      if (load === undefined) throw new Error("nothing is loading");
      load(answer);
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    fire() {
      for (const task of [...timers]) {
        timers.delete(task);
        task();
      }
    },
  };
}

describe("ComparisonStore", () => {
  it("loads the dataset the settings name, and forgets it with the comparison", async () => {
    const { store, loads, answer } = setup();
    expect(store.getView()).toEqual({ status: "none" });
    store.reload();
    expect(loads).toHaveLength(0);
    store.setDataset(A);
    store.setDataset(A);
    expect(loads).toHaveLength(1);
    expect(store.getView()).toEqual({ status: "loading" });
    await answer(ready(A, 1));
    expect(store.getView()).toMatchObject({ status: "ready", data: { revision: 1 } });
    store.setDataset(null);
    expect(store.getView()).toEqual({ status: "none" });
  });

  it("never shows one dataset's rows for another", async () => {
    const { store, loads, answer } = setup();
    store.setDataset(A);
    store.setDataset(B);
    expect(loads).toHaveLength(1);
    await answer(ready(A, 1));
    expect(store.getView()).toEqual({ status: "loading" });
    expect(loads).toHaveLength(2);
    await answer(ready(B, 4));
    expect(store.getView()).toMatchObject({ data: { datasetId: B } });
  });

  it("loads a burst of changes once, keeps the old rows meanwhile, and misses none", async () => {
    const { store, loads, timers, answer, fire } = setup();
    store.setDataset(A);
    await answer(ready(A, 1));
    store.onUpdated({ datasetId: B, datasetRevision: 9 });
    store.onUpdated({ datasetId: A, datasetRevision: 1 });
    expect(timers.size).toBe(0);
    for (const datasetRevision of [2, 3, 4]) store.onUpdated({ datasetId: A, datasetRevision });
    expect(timers.size).toBe(1);
    fire();
    expect(loads).toHaveLength(2);
    expect(store.getView()).toMatchObject({ status: "ready", data: { revision: 1 } });
    // Changed again while loading: the answer may be older than that.
    store.onUpdated({ datasetId: A, datasetRevision: 5 });
    await answer(ready(A, 4));
    expect(store.getView()).toMatchObject({ data: { revision: 4 } });
    fire();
    await answer(ready(A, 5));
    expect(timers.size).toBe(0);
    expect(loads).toHaveLength(3);
  });

  it("loads again after a rejoin, also when a load was running", async () => {
    const { store, loads, answer, fire } = setup();
    store.setDataset(A);
    store.reload();
    expect(loads).toHaveLength(1);
    await answer(ready(A, 1));
    fire();
    expect(loads).toHaveLength(2);
  });

  it("says when it is unavailable or failed, and does not try again by itself", async () => {
    const { store, loads, timers, answer } = setup();
    store.setDataset(A);
    store.onUpdated({ datasetId: A, datasetRevision: 2 });
    await answer({ ok: true, comparison: { status: "unavailable" } });
    expect(store.getView()).toEqual({ status: "unavailable" });
    expect(timers.size).toBe(0);
    store.reload();
    await answer(ready(A, 2));
    store.reload();
    await answer({ ok: false });
    expect(store.getView()).toMatchObject({ status: "failed", data: { revision: 2 } });
    expect(timers.size).toBe(0);
    expect(loads).toHaveLength(3);
  });

  it("asks again on every update and clears what it showed once access is gone", async () => {
    const { store, loads, answer, fire } = setup();
    store.setDataset(A);
    await answer(ready(A, 1));
    store.onUpdated({ datasetId: A, datasetRevision: 2 });
    fire();
    expect(loads).toHaveLength(2);
    await answer({ ok: true, comparison: { status: "unavailable" } });
    expect(store.getView()).toEqual({ status: "unavailable" });
    // Readable again later: the next update loads it again.
    store.onUpdated({ datasetId: A, datasetRevision: 3 });
    fire();
    await answer(ready(A, 3));
    expect(store.getView()).toMatchObject({ status: "ready", data: { revision: 3 } });
  });
});

describe("loadComparison", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("treats a refused read as unavailable, and any other failure as a failure", async () => {
    for (const [status, expected] of [
      [401, { ok: true, comparison: { status: "unavailable" } }],
      [403, { ok: true, comparison: { status: "unavailable" } }],
      [404, { ok: true, comparison: { status: "unavailable" } }],
      [500, { ok: false }],
    ] as const) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ error: { code: "x" } }, { status })),
      );
      expect(await loadComparison("chart")).toEqual(expected);
    }
  });
});
