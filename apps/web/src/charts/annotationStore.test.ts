import type { Annotation, Comment } from "@livecolab/shared";
import { describe, expect, it } from "vitest";
import { seriesKey, type AnnotationPlaces } from "../render/annotations";
import {
  NOT_SHOWN_FILTERS,
  NOT_SHOWN_SETTINGS,
  TARGET_REMOVED,
  annotationMarks,
} from "./annotationMarks";
import { AnnotationStore, annotationEvent, type AnnotationsAnswer } from "./annotationStore";

const CHART = "00000000-0000-4000-8000-0000000000c1";
const USER = "00000000-0000-4000-8000-0000000000a1";
const ROW = "00000000-0000-4000-8000-0000000000b1";

function comment(annotationId: string, position: number, body: string): Comment {
  return {
    id: `00000000-0000-4000-8000-${String(position).padStart(12, "0")}`,
    annotationId,
    position,
    authorId: USER,
    authorName: "Ada",
    body,
    deleted: false,
    edited: false,
    createdAt: "2026-12-22T10:00:00.000Z",
  };
}

function annotation(id: string, number: number, extra: Partial<Annotation> = {}): Annotation {
  return {
    id,
    chartId: CHART,
    number,
    anchor: { kind: "point", rowId: ROW, seriesKey: seriesKey(["y", null]) },
    status: "open",
    orphaned: false,
    version: 1,
    authorId: USER,
    authorName: "Ada",
    createdAt: "2026-12-22T10:00:00.000Z",
    comments: [comment(id, 1, "First")],
    ...extra,
  };
}

/** A load the test answers when it chooses. */
function deferred() {
  const answers: ((answer: AnnotationsAnswer) => void)[] = [];
  const load = () => new Promise<AnnotationsAnswer>((resolve) => answers.push(resolve));
  return { load, answer: (answer: AnnotationsAnswer) => answers.shift()?.(answer) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the annotation store", () => {
  it("keeps the events that arrive while it loads, on top of what the load returns", async () => {
    const { load, answer } = deferred();
    const store = new AnnotationStore(load);
    store.reload();
    expect(store.getView().status).toBe("loading");
    const two = annotation("a2", 2);
    store.apply({ kind: "created", annotation: two });
    store.apply({ kind: "comment", comment: comment("a1", 2, "A reply") });
    // The load was read before both events: it has annotation 1 with its first comment only.
    answer({ ok: true, annotations: [annotation("a1", 1)] });
    await settle();
    const view = store.getView();
    expect(view.status).toBe("ready");
    expect(view.annotations.map((a) => a.number)).toEqual([1, 2]);
    expect(view.annotations[0]?.comments.map((c) => c.body)).toEqual(["First", "A reply"]);
  });

  it("keeps the newest version, and a deleted comment deleted", async () => {
    const { load, answer } = deferred();
    const store = new AnnotationStore(load);
    store.reload();
    answer({ ok: true, annotations: [annotation("a1", 1)] });
    await settle();
    const { id, chartId, number, anchor, status, orphaned, authorId, authorName, createdAt } =
      annotation("a1", 1);
    const summary = {
      id,
      chartId,
      number,
      anchor,
      status,
      orphaned,
      authorId,
      authorName,
      createdAt,
      version: 1,
    };
    store.apply({ kind: "updated", annotation: { ...summary, status: "resolved", version: 3 } });
    store.apply({ kind: "updated", annotation: { ...summary, orphaned: true, version: 2 } });
    expect(store.getView().annotations[0]).toMatchObject({ status: "resolved", orphaned: false });
    const deleted = { ...comment("a1", 1, ""), body: null, deleted: true, authorId: null };
    store.apply({ kind: "comment", comment: deleted });
    store.apply({ kind: "comment", comment: comment("a1", 1, "An edit sent before the delete") });
    expect(store.getView().annotations[0]?.comments[0]).toMatchObject({ deleted: true });
    store.apply({ kind: "deleted", annotationId: "a1" });
    expect(store.getView().annotations).toEqual([]);
  });

  it("parses only the events of its own chart", () => {
    const created = { annotation: annotation("00000000-0000-4000-8000-0000000000d1", 1) };
    expect(annotationEvent("annotation:created", created, CHART)).toMatchObject({
      kind: "created",
    });
    expect(annotationEvent("annotation:created", created, "another chart")).toBeNull();
    expect(annotationEvent("annotation:created", { annotation: {} }, CHART)).toBeNull();
  });
});

describe("markers and notes", () => {
  const point = { kind: "point" as const, x: 1, y: 2, text: "Visits, March: 170" };
  const places = (drawn: boolean): AnnotationPlaces => ({
    axes: { x: { kind: "category", name: "Month", labels: [] }, y: { kind: "number", name: "V" } },
    anchorAt: () => null,
    place: () => (drawn ? point : null),
  });
  const data = { columns: [], rows: [], allRows: [{ id: ROW, data: {} }] };

  it("draws open ones, resolved ones only when shown or selected, and never orphaned ones", () => {
    const list = [
      annotation("open", 1),
      annotation("done", 2, { status: "resolved" }),
      annotation("gone", 3, { orphaned: true }),
    ];
    const base = { annotations: list, places: places(true), data, hiddenByFilters: false };
    const hidden = annotationMarks({ ...base, selected: null, showResolved: false });
    expect(hidden.marks.map((m) => m.id)).toEqual(["open"]);
    expect(hidden.states.get("gone")).toEqual({ target: "A point", note: TARGET_REMOVED });
    expect(hidden.states.get("open")).toEqual({ target: point.text, note: null });
    const selected = annotationMarks({ ...base, selected: "done", showResolved: false });
    expect(selected.marks.map((m) => [m.id, m.selected, m.resolved])).toEqual([
      ["open", false, false],
      ["done", true, true],
    ]);
    const shown = annotationMarks({ ...base, selected: null, showResolved: true });
    expect(shown.marks.map((m) => m.id)).toEqual(["open", "done"]);
  });

  it("says why a marker is not drawn: the filters or the chart's settings", () => {
    const one = [annotation("a", 1)];
    const base = { annotations: one, selected: null, showResolved: false };
    // The row exists but is filtered out.
    const filtered = annotationMarks({
      ...base,
      places: places(false),
      data,
      hiddenByFilters: false,
    });
    expect(filtered.states.get("a")?.note).toBe(NOT_SHOWN_FILTERS);
    const settings = annotationMarks({
      ...base,
      places: places(false),
      data: { ...data, rows: [{ id: ROW, data: {} }] },
      hiddenByFilters: false,
    });
    expect(settings.states.get("a")?.note).toBe(NOT_SHOWN_SETTINGS);
    const nothing = annotationMarks({ ...base, places: null, data: null, hiddenByFilters: true });
    expect(nothing.states.get("a")?.note).toBe(NOT_SHOWN_FILTERS);
  });
});
