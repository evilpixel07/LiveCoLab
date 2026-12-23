import type { VersionEntry, VersionSummary } from "@livecolab/shared";
import { describe, expect, it, vi } from "vitest";
import {
  VersionStore,
  mergeNewest,
  peopleText,
  planText,
  summaryText,
  type VersionsAnswer,
} from "./versions";

const NOTHING: VersionSummary = {
  start: null,
  settings: [],
  data: null,
  steps: false,
  cellsChanged: 0,
  rowsAdded: 0,
  rowsRemoved: 0,
};

function entry(number: number, change: Partial<VersionEntry> = {}): VersionEntry {
  return {
    number,
    kind: "auto",
    label: null,
    createdAt: "2026-12-23T10:00:00.000Z",
    savedBy: null,
    authors: [],
    summary: NOTHING,
    restoredFromVersion: null,
    ...change,
  };
}

/** Versions `from` down to `to`. */
const range = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, at) => entry(from - at));
const numbersOf = (versions: readonly VersionEntry[]) => versions.map(({ number }) => number);

describe("mergeNewest", () => {
  it("joins pages that touch, and starts over after a gap", () => {
    expect(numbersOf(mergeNewest([], range(3, 1)))).toEqual([3, 2, 1]);
    expect(numbersOf(mergeNewest(range(4, 1), range(6, 4)))).toEqual([6, 5, 4, 3, 2, 1]);
    expect(numbersOf(mergeNewest(range(2, 1), range(4, 3)))).toEqual([4, 3, 2, 1]);
    expect(numbersOf(mergeNewest(range(2, 1), range(9, 7)))).toEqual([9, 8, 7]);
    // One saved after the page was read stays.
    expect(numbersOf(mergeNewest(range(5, 1), range(4, 2)))).toEqual([5, 4, 3, 2, 1]);
  });
});

describe("VersionStore", () => {
  /** A server with versions 1 to `newest`, in pages of 3. */
  function server(newest: number) {
    const state = { newest, fails: false };
    const load = vi.fn((before?: number): Promise<VersionsAnswer> => {
      const top = before === undefined ? state.newest : before - 1;
      return Promise.resolve(
        state.fails ? { ok: false } : { ok: true, versions: range(top, Math.max(1, top - 2)) },
      );
    });
    return { state, load, store: new VersionStore(load) };
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("lists the newest page, then older ones until version 1", async () => {
    const { store } = server(5);
    expect(store.getView().status).toBe("loading");
    store.reload();
    await settled();
    expect(numbersOf(store.getView().versions)).toEqual([5, 4, 3]);
    expect(store.getView().more).toBe(true);
    store.loadOlder();
    expect(store.getView().older).toBe("loading");
    await settled();
    expect(numbersOf(store.getView().versions)).toEqual([5, 4, 3, 2, 1]);
    expect(store.getView()).toMatchObject({ more: false, older: "idle" });
  });

  it("loads a version it is told about, once, also when told during a load", async () => {
    const { state, load, store } = server(2);
    store.reload();
    state.newest = 3;
    store.onCreated(3);
    await settled();
    expect(numbersOf(store.getView().versions)).toEqual([3, 2, 1]);
    const loads = load.mock.calls.length;
    store.onCreated(3);
    await settled();
    expect(load).toHaveBeenCalledTimes(loads);
  });

  it("adds a version saved here at once, and loads when others came between", async () => {
    const { state, load, store } = server(2);
    store.reload();
    await settled();
    store.add(entry(3, { kind: "named", label: "Mine" }));
    expect(store.getView().versions[0]?.label).toBe("Mine");
    expect(load).toHaveBeenCalledTimes(1);
    state.newest = 5;
    store.add(entry(5));
    await settled();
    expect(numbersOf(store.getView().versions)).toEqual([5, 4, 3, 2, 1]);
  });

  it("says when loading failed, and keeps a list it already has", async () => {
    const { state, store } = server(5);
    state.fails = true;
    store.reload();
    await settled();
    expect(store.getView().status).toBe("failed");
    state.fails = false;
    store.reload();
    await settled();
    state.fails = true;
    store.loadOlder();
    store.reload();
    await settled();
    expect(store.getView()).toMatchObject({ status: "ready", older: "failed", more: true });
    expect(numbersOf(store.getView().versions)).toEqual([5, 4, 3]);
  });
});

describe("summaryText", () => {
  it("says what changed in plain words", () => {
    const text = (change: Partial<VersionSummary>) => summaryText({ ...NOTHING, ...change });
    expect(text({ start: "created" })).toBe("The chart as it was created.");
    expect(text({ start: "existing" })).toBe("The chart when its history began.");
    expect(text({})).toBe("No changes since the version before.");
    expect(text({ settings: ["title", "type"], cellsChanged: 1 })).toBe(
      "Changed title and chart type. 1 cell edited.",
    );
    expect(text({ settings: ["title", "type", "colorScheme", "comparison", "encoding.x"] })).toBe(
      "Changed title, chart type, colors, and 2 more settings.",
    );
    expect(
      text({ data: "import", steps: true, cellsChanged: 1200, rowsAdded: 2, rowsRemoved: 1 }),
    ).toBe(
      `New data was imported. Changed the dataset’s steps. ${(1200).toLocaleString()} cells edited, 2 rows added, and 1 row removed.`,
    );
  });
});

describe("planText", () => {
  const plan = {
    data: "copy" as const,
    datasetName: "Sales",
    publicSource: false,
    otherCharts: [
      { id: "a", title: "North" },
      { id: "b", title: "South" },
    ],
    hiddenCharts: 0,
  };
  it("says a copy is made and which charts stay as they are", () => {
    expect(planText(plan).slice(1)).toEqual([
      "Other charts use “Sales”, so the older data goes into a copy for this chart.",
      "These stay as they are: “North” and “South”.",
    ]);
    expect(planText({ ...plan, hiddenCharts: 1 }).at(-1)).toBe(
      "These stay as they are: “North”, “South”, and 1 chart you can’t see.",
    );
    expect(planText({ ...plan, publicSource: true, otherCharts: [] }).slice(1)).toEqual([
      "“Sales” comes from a public source, so the older data goes into a copy for this chart. The copy can be edited and is not refreshed.",
    ]);
  });
  it("says nothing about a copy when there is none", () => {
    expect(planText({ ...plan, data: "replace", otherCharts: [] })).toHaveLength(1);
    expect(planText({ ...plan, data: "keep" })).toHaveLength(1);
  });
});

describe("peopleText", () => {
  it("tells who saved a version from who made its changes", () => {
    const ana = { id: "a", name: "Ana" };
    const ben = { id: "b", name: "Ben" };
    const gone = { id: "c", name: null };
    expect(peopleText(entry(2))).toBeNull();
    expect(peopleText(entry(2, { authors: [ana, gone] }))).toBe(
      "Changes by Ana and Someone who left",
    );
    expect(
      peopleText(entry(1, { authors: [ana], summary: { ...NOTHING, start: "created" } })),
    ).toBe("Created by Ana");
    expect(peopleText(entry(2, { savedBy: ana, authors: [ana] }))).toBe("Saved by Ana");
    expect(peopleText(entry(2, { kind: "restore", savedBy: ana, authors: [ana] }))).toBe(
      "Restored by Ana",
    );
    expect(peopleText(entry(2, { savedBy: ana, authors: [ana, ben] }))).toBe(
      "Saved by Ana, with changes by Ben",
    );
  });
});
