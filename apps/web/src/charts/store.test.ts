import { randomUUID } from "node:crypto";
import type {
  ApiSourceStatus,
  ChartJoinAck,
  ChartJoinPayload,
  ChartLevel,
  OpAppliedPayload,
  OpRejectionCode,
  OpSubmitAck,
  OpSubmitPayload,
} from "@livecolab/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { clearPendingEdits, pendingStorageKey } from "./pendingStorage";
import {
  ChartStore,
  chartData,
  type ChartChannel,
  type ChartChannelHandlers,
  type EditOutcome,
  type PendingStorage,
  type RawRows,
} from "./store";

const workspaceId = randomUUID();
const chartId = randomUUID();
const datasetId = randomUUID();
const month = randomUUID();
const visits = randomUUID();
const march = randomUUID();
const otherUser = randomUUID();
const me = randomUUID();

function snapshot(
  overrides: {
    revision?: number;
    datasetRevision?: number;
    title?: string;
    pipeline?: unknown[];
    output?: unknown;
    source?: ApiSourceStatus;
  } = {},
) {
  return {
    chartId,
    chart: {
      id: chartId,
      workspaceId,
      title: overrides.title ?? "Monthly visits",
      type: "bar",
      dataset: {
        id: datasetId,
        name: "Sample data",
        readOnly: false,
        source: overrides.source ?? null,
      },
      updatedAt: new Date().toISOString(),
    },
    config: { encoding: { x: month, y: [visits] } },
    revision: overrides.revision ?? 0,
    datasetRevision: overrides.datasetRevision ?? 1,
    columns: [
      { id: month, name: "Month", type: "string" },
      { id: visits, name: "Visits", type: "number" },
    ],
    rows: [{ id: march, data: { [month]: "March", [visits]: 170 } }],
    pipeline: overrides.pipeline ?? [],
    pipelineVersion: overrides.pipeline === undefined ? 0 : 1,
    output: overrides.output ?? null,
    level: "edit",
  };
}

/** A fake socket: records what the store sends and lets the test deliver server events. */
class FakeChannel implements ChartChannel {
  joins: ((ack: ChartJoinAck) => void)[] = [];
  joinPayloads: ChartJoinPayload[] = [];
  leaves = 0;
  submits: { op: OpSubmitPayload; ack: (ack: OpSubmitAck) => void }[] = [];
  handlers: ChartChannelHandlers | null = null;
  online = true;

  connected() {
    return this.online;
  }

  join(payload: ChartJoinPayload, onAck: (ack: ChartJoinAck) => void) {
    this.joinPayloads.push(payload);
    this.joins.push(onAck);
  }
  leave() {
    this.leaves += 1;
  }
  submit(op: OpSubmitPayload, onAck: (ack: OpSubmitAck) => void) {
    this.submits.push({ op, ack: onAck });
  }
  listen(handlers: ChartChannelHandlers) {
    this.handlers = handlers;
    return () => {
      this.handlers = null;
    };
  }

  /** Answers the latest `chart:join` the way the server does: snapshot first, then the ack. */
  answerJoin(payload: unknown = snapshot()) {
    this.handlers?.snapshot(payload);
    const level = (payload as { level?: ChartLevel }).level ?? "edit";
    this.joins.at(-1)?.({ ok: true, chartId, level });
  }
  applied(payload: OpAppliedPayload) {
    this.handlers?.applied(payload);
  }
  lastSubmit() {
    const last = this.submits.at(-1);
    if (last === undefined) throw new Error("nothing submitted");
    return last;
  }
}

class MemoryStorage implements PendingStorage {
  readonly items = new Map<string, string>();
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  get length() {
    return this.items.size;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
}

function titleApplied(
  revision: number,
  value: string,
  opId: string = randomUUID(),
): OpAppliedPayload {
  return {
    opId,
    scope: "chart",
    scopeId: chartId,
    kind: "setField",
    target: "title",
    value,
    revision,
    authorId: otherUser,
  };
}

function cellApplied(revision: number, value: number | null): OpAppliedPayload {
  return {
    opId: randomUUID(),
    scope: "dataset",
    scopeId: datasetId,
    kind: "setCell",
    target: { datasetId, rowId: march, columnId: visits },
    value,
    revision,
    authorId: otherUser,
  };
}

let channel: FakeChannel;
let storage: MemoryStorage;

function openStore(userId: string = me): ChartStore {
  const store = new ChartStore({ chartId, userId, workspaceId, channel, storage });
  store.start();
  return store;
}

function readyStore(): ChartStore {
  const store = openStore();
  channel.answerJoin();
  return store;
}

beforeEach(() => {
  channel = new FakeChannel();
  storage = new MemoryStorage();
});

describe("ChartStore", () => {
  it("joins the chart and renders its snapshot", () => {
    const store = openStore();
    expect(channel.joins).toHaveLength(1);
    expect(store.getView().status).toBe("loading");
    channel.answerJoin();
    const view = store.getView();
    expect(view.status).toBe("ready");
    expect(view.level).toBe("edit");
    expect(view.chart?.title).toBe("Monthly visits");
    expect(view.chart?.rows[0]?.data[visits]).toBe(170);
  });

  it("renders pending operations over the confirmed state until they are acknowledged", () => {
    const store = readyStore();
    expect(store.edit({ kind: "setField", target: "title", value: "Weekly visits" })).toEqual({
      ok: true,
    });
    expect(store.edit({ kind: "setCell", rowId: march, columnId: visits, value: 200 })).toEqual({
      ok: true,
    });
    const view = store.getView();
    expect(view.chart?.title).toBe("Weekly visits");
    expect(view.chart?.rows[0]?.data[visits]).toBe(200);
    expect(view.pendingCount).toBe(2);
    expect(store.getConfirmed()?.title).toBe("Monthly visits");
    expect(store.getConfirmed()?.rows[0]?.data[visits]).toBe(170);

    const [title, cell] = channel.submits;
    expect(title?.op).toMatchObject({ scope: "chart", baseRevision: 0, target: "title" });
    expect(cell?.op).toMatchObject({
      scope: "dataset",
      baseRevision: 1,
      target: { datasetId, rowId: march, columnId: visits },
    });
    title?.ack({ ok: true, opId: title.op.opId, revision: 1 });
    cell?.ack({ ok: true, opId: cell.op.opId, revision: 2 });
    expect(store.getView().pendingCount).toBe(0);
    expect(store.getConfirmed()?.title).toBe("Weekly visits");
    expect(store.getConfirmed()?.rows[0]?.data[visits]).toBe(200);
  });

  it("takes a server value for a field with a pending operation into confirmed state only", () => {
    const store = readyStore();
    store.edit({ kind: "setField", target: "title", value: "Mine" });
    channel.applied(titleApplied(1, "Theirs"));
    // Confirmed has the server's value; the rendered title is still the pending one.
    expect(store.getConfirmed()?.title).toBe("Theirs");
    expect(store.getView().chart?.title).toBe("Mine");
    // Mine committed later, so it wins once acknowledged.
    const { op, ack } = channel.lastSubmit();
    ack({ ok: true, opId: op.opId, revision: 2 });
    expect(store.getConfirmed()?.title).toBe("Mine");
    expect(store.getView().chart?.title).toBe("Mine");
    expect(store.getView().pendingCount).toBe(0);
  });

  it("rolls a rejected operation back and names the field and the reason", () => {
    const store = readyStore();
    store.edit({ kind: "setField", target: "title", value: "Rejected title" });
    store.edit({ kind: "setCell", rowId: march, columnId: visits, value: 300 });
    const [title] = channel.submits;
    title?.ack({ ok: false, opId: title.op.opId, code: "forbidden" });
    // The rejection also arrives as `op:rejected`; the second copy changes nothing.
    channel.handlers?.rejected({ opId: title?.op.opId ?? null, code: "forbidden" });

    const view = store.getView();
    expect(view.chart?.title).toBe("Monthly visits");
    // The other pending operation stays rendered.
    expect(view.chart?.rows[0]?.data[visits]).toBe(300);
    expect(view.pendingCount).toBe(1);
    expect(view.message).toBe("Couldn’t save the title: you can only view this chart.");
    store.dismissMessage();
    expect(store.getView().message).toBeNull();
  });

  it.each<[OpRejectionCode, string]>([
    ["target_missing", "Couldn’t save Visits for March: the row no longer exists."],
    ["unavailable", "Couldn’t save Visits for March: the server couldn’t save it, so try again."],
  ])("names the cell in a %s rejection", (code, message) => {
    const store = readyStore();
    store.edit({ kind: "setCell", rowId: march, columnId: visits, value: 1 });
    const { op } = channel.lastSubmit();
    channel.handlers?.rejected({ opId: op.opId, code });
    expect(store.getView().message).toBe(message);
    expect(store.getView().chart?.rows[0]?.data[visits]).toBe(170);
  });

  it("applies its own operation once: the op:applied after the ack is ignored by opId", () => {
    const store = readyStore();
    store.edit({ kind: "setField", target: "title", value: "Once" });
    const { op, ack } = channel.lastSubmit();
    ack({ ok: true, opId: op.opId, revision: 1 });
    const afterAck = store.getView();
    channel.applied({ ...titleApplied(1, "Once", op.opId), authorId: "me" });
    // Nothing changed, and no resync was requested.
    expect(store.getView()).toBe(afterAck);
    expect(channel.joins).toHaveLength(1);
    // The next revision still applies.
    channel.applied(titleApplied(2, "Next"));
    expect(store.getView().chart?.title).toBe("Next");
  });

  it("applies its own op:applied that arrives before the ack once", () => {
    const store = readyStore();
    store.edit({ kind: "setField", target: "title", value: "Early" });
    const { op, ack } = channel.lastSubmit();
    channel.applied(titleApplied(1, "Early", op.opId));
    expect(store.getView().pendingCount).toBe(0);
    const before = store.getConfirmed();
    ack({ ok: true, opId: op.opId, revision: 1 });
    expect(store.getConfirmed()).toBe(before);
    expect(channel.joins).toHaveLength(1);
  });

  it("requests a resync when a revision is skipped, holding later operations until the snapshot", () => {
    const store = readyStore();
    channel.applied(titleApplied(1, "One"));
    channel.applied(titleApplied(3, "Three"));
    // Revision 2 is missing: a new chart:join.
    expect(channel.joins).toHaveLength(2);
    expect(store.getView().chart?.title).toBe("One");
    channel.applied(titleApplied(4, "Four"));
    expect(store.getView().chart?.title).toBe("One");
    // The snapshot is at revision 3; the held revision 4 applies on top of it.
    channel.answerJoin(snapshot({ revision: 3, title: "Three" }));
    expect(store.getView().chart?.title).toBe("Four");
    expect(channel.joins).toHaveLength(2);
  });

  it("shows a failed refresh over the data it keeps, and clears it with the next data", () => {
    const at = "2026-12-19T10:00:00.000Z";
    const source: ApiSourceStatus = {
      provider: "frankfurter",
      group: null,
      lastSuccessAt: at,
      lastError: null,
      latestDate: "2026-12-18",
      missing: [],
    };
    const store = openStore();
    const failed = (payload: object) => channel.handlers?.refreshFailed(payload);
    const error = "The provider did not answer within 10 seconds.";
    // Before the snapshot: held, then applied, since the snapshot may have been read first.
    failed({ datasetId, error, lastSuccessAt: at });
    channel.answerJoin(snapshot({ source }));
    expect(store.getView().chart?.datasetSource).toEqual({ ...source, lastError: error });
    const rows = store.getView().chart?.rows;
    expect(rows).toHaveLength(1);

    // New data: a rejoin whose snapshot has no error. A late failure of older data is ignored.
    channel.handlers?.datasetUpdated({ datasetId, datasetRevision: 2, reason: "refresh" });
    const newer = { ...source, lastSuccessAt: "2026-12-19T10:05:00.000Z" };
    channel.answerJoin(snapshot({ datasetRevision: 2, source: newer }));
    failed({ datasetId, error, lastSuccessAt: at });
    failed({ datasetId: randomUUID(), error, lastSuccessAt: newer.lastSuccessAt });
    failed({ datasetId });
    expect(store.getView().chart?.datasetSource).toEqual(newer);
    failed({ datasetId, error, lastSuccessAt: newer.lastSuccessAt });
    expect(store.getView().chart?.datasetSource?.lastError).toBe(error);
  });

  it("shows that unchanged data was checked, without rejoining, and clears a failure", () => {
    const source: ApiSourceStatus = {
      provider: "frankfurter",
      group: null,
      lastSuccessAt: "2026-12-19T10:00:00.000Z",
      lastError: "The provider did not answer within 10 seconds.",
      latestDate: "2026-12-18",
      missing: [],
    };
    const checked = { ...source, lastError: null, lastSuccessAt: "2026-12-19T10:05:00.000Z" };
    const store = openStore();
    const send = (payload: object) => channel.handlers?.sourceChecked(payload);
    const shown = () => store.getView().chart?.datasetSource;
    // Held until the snapshot, which here was read before the check was stored.
    send({ datasetId, source: checked });
    channel.answerJoin(snapshot({ source }));
    expect(shown()).toEqual(checked);
    const joins = channel.joins.length;

    // A failure after that check stays when the check is repeated or an older one arrives.
    const error = "Could not reach the provider.";
    channel.handlers?.refreshFailed({ datasetId, error, lastSuccessAt: checked.lastSuccessAt });
    send({ datasetId, source: checked });
    send({ datasetId, source });
    send({
      datasetId: randomUUID(),
      source: { ...checked, lastSuccessAt: "2027-01-01T00:00:00Z" },
    });
    expect(shown()).toEqual({ ...checked, lastError: error });

    const later = { ...checked, lastSuccessAt: "2026-12-19T10:06:00.000Z" };
    send({ datasetId, source: later });
    expect(shown()).toEqual(later);
    expect(channel.joins).toHaveLength(joins);
  });

  it("rejoins when an import replaces its dataset's data or the chart switches datasets", () => {
    readyStore();
    const updated = (payload: unknown) => channel.handlers?.datasetUpdated(payload);
    // Not newer, another dataset, another chart, or malformed: nothing to do.
    updated({ datasetId, datasetRevision: 1, reason: "import" });
    updated({ datasetId: randomUUID(), datasetRevision: 5, reason: "import" });
    updated({
      datasetId: randomUUID(),
      datasetRevision: 1,
      reason: "switch",
      chartId: randomUUID(),
    });
    updated({ datasetId });
    expect(channel.joins).toHaveLength(1);
    // Replaced data: a rejoin, whose snapshot has the new rows.
    updated({ datasetId, datasetRevision: 2, reason: "import" });
    expect(channel.joins).toHaveLength(2);
    channel.answerJoin(snapshot({ datasetRevision: 2 }));
    // This chart now uses another dataset.
    updated({ datasetId: randomUUID(), datasetRevision: 1, reason: "switch", chartId });
    expect(channel.joins).toHaveLength(3);
  });

  describe("shared filters", () => {
    const filter = (value: number) => [{ columnId: visits, op: "gte", value }];
    const edit = (value: number) =>
      ({ kind: "setField", target: "filters.shared", value: filter(value) }) as const;
    const filtersOf = (store: ChartStore) =>
      (store.getView().chart?.config.filters as { shared?: unknown } | undefined)?.shared;
    const filtersApplied = (revision: number, value: number, opId: string = randomUUID()) =>
      ({
        opId,
        scope: "chart",
        scopeId: chartId,
        revision,
        kind: "setField",
        target: "filters.shared",
        value: filter(value),
        authorId: otherUser,
      }) as OpAppliedPayload;

    it("saves against the reviewed revision, and shows the filters only once saved", () => {
      const store = readyStore();
      const outcomes: EditOutcome[] = [];
      const onOutcome = (outcome: EditOutcome) => outcomes.push(outcome);
      channel.applied(titleApplied(1, "Renamed"));
      expect(store.edit(edit(5), { reviewed: 0, onOutcome })).toEqual({ ok: true });
      const { op, ack } = channel.lastSubmit();
      expect(op).toMatchObject({ target: "filters.shared", baseRevision: 0 });
      expect(filtersOf(store)).toBeUndefined();
      expect(store.getView()).toMatchObject({ savingFilters: true, pendingCount: 1, revision: 1 });
      // One at a time: the next one would not be based on this one's result.
      expect(store.edit(edit(6))).toMatchObject({ ok: false });

      ack({ ok: true, opId: op.opId, revision: 2 });
      channel.applied(filtersApplied(2, 5, op.opId));
      expect(outcomes).toEqual([{ ok: true }]);
      expect(filtersOf(store)).toEqual(filter(5));
      expect(store.getView()).toMatchObject({ savingFilters: false, revision: 2 });
      expect(store.edit(edit(6))).toEqual({ ok: true });
      expect(channel.lastSubmit().op.baseRevision).toBe(2);
    });

    it("reports a conflict to the caller, with the other editor's filters in place", () => {
      const store = readyStore();
      const outcomes: EditOutcome[] = [];
      store.edit(edit(5), { onOutcome: (outcome) => outcomes.push(outcome) });
      const { op, ack } = channel.lastSubmit();
      channel.applied(filtersApplied(1, 9));
      ack({ ok: false, opId: op.opId, code: "conflict" });
      channel.handlers?.rejected({ opId: op.opId, code: "conflict" });
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({ ok: false, conflict: true });
      expect(filtersOf(store)).toEqual(filter(9));
      expect(store.getView()).toMatchObject({ savingFilters: false, message: null });
    });

    it("keeps the reviewed revision over a reload, and then says itself what was not saved", () => {
      const store = readyStore();
      store.edit(edit(5));
      const { op } = channel.lastSubmit();
      store.stop();
      channel = new FakeChannel();
      const reloaded = openStore();
      channel.answerJoin(snapshot({ revision: 3 }));
      const resent = channel.lastSubmit();
      expect(resent.op).toEqual(op);
      expect(filtersOf(reloaded)).toBeUndefined();
      resent.ack({ ok: false, opId: op.opId, code: "conflict" });
      expect(reloaded.getView().message).toBe(
        "Couldn’t save the shared filters: another editor changed this setting first.",
      );
    });
  });

  describe("a dataset with transformation steps", () => {
    const doubled = randomUUID();
    const steps = [
      { type: "filter", id: randomUUID(), condition: { columnId: visits, op: "gt", value: 100 } },
      { type: "computed", id: doubled, name: "Double", expression: "[Visits] * 2" },
    ];
    const output = {
      ok: true,
      columns: [
        { id: month, name: "Month", type: "string" },
        { id: visits, name: "Visits", type: "number" },
        { id: doubled, name: "Double", type: "number" },
      ],
      rows: [{ id: march, data: { [month]: "March", [visits]: 170, [doubled]: 340 } }],
    };
    const rawRows = [{ id: march, data: { [month]: "March", [visits]: 170 } }];
    /** As the server sends it: the output only, without the raw rows. */
    const stepped = (level = "edit", datasetRevision = 2) => ({
      ...snapshot({ datasetRevision, pipeline: steps, output }),
      rows: null,
      level,
    });
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    function storeWithLoader() {
      const loads: { datasetId: string; revision: number; answer: (r: RawRows) => void }[] = [];
      const store = new ChartStore({
        chartId,
        userId: me,
        workspaceId,
        channel,
        storage,
        loadRows: (id, revision) =>
          new Promise<RawRows>((answer) => loads.push({ datasetId: id, revision, answer })),
      });
      store.start();
      return { store, loads };
    }

    it("lets an editor draw the output at once, then edit once the raw rows are loaded", async () => {
      const { store, loads } = storeWithLoader();
      channel.answerJoin(stepped());
      const chart = store.getView().chart;
      if (chart === null) throw new Error("not ready");
      expect(chart.rawRows).toBe("loading");
      expect(chartData(chart)).toBe(chart.output);
      expect(loads.map(({ datasetId: d, revision }) => [d, revision])).toEqual([[datasetId, 2]]);
      // No cell edits until the rows are here; an operation from someone else waits too.
      expect(store.edit({ kind: "setCell", rowId: march, columnId: visits, value: 1 })).toEqual({
        ok: false,
        error: "The rows are still loading. Try again in a moment.",
      });
      channel.applied(cellApplied(3, 150));

      loads[0]?.answer({ ok: true, rows: rawRows });
      await flush();
      const loaded = store.getView().chart;
      if (loaded === null) throw new Error("not ready");
      expect(loaded.rawRows).toBe("loaded");
      // The held operation was applied to the raw rows, and the output recomputed from them.
      expect(loaded.rows[0]?.data[visits]).toBe(150);
      expect(loaded.output).toBeNull();
      const data = chartData(loaded);
      expect(data.ok && data.rows[0]?.data[doubled]).toBe(300);

      // A pending edit is drawn through the same steps.
      store.edit({ kind: "setCell", rowId: march, columnId: visits, value: 60 });
      expect(chartData(store.getView().chart ?? loaded)).toEqual({
        ok: true,
        columns: output.columns,
        rows: [],
      });
    });

    it("starts again when the dataset moves on during the load, and fails with Retry otherwise", async () => {
      const { store, loads } = storeWithLoader();
      channel.answerJoin(stepped());
      loads[0]?.answer({ ok: false, reason: "changed" });
      await flush();
      // A full rejoin: without raw rows, a replay could not be applied.
      expect(channel.joinPayloads.at(-1)).toEqual({ chartId });
      channel.answerJoin(stepped("edit", 3));
      expect(loads[1]?.revision).toBe(3);
      loads[1]?.answer({ ok: false, reason: "failed" });
      await flush();
      expect(store.getView().status).toBe("failed");
    });

    it("gives a viewer the output only, with a new snapshot when the data changes", () => {
      const { store, loads } = storeWithLoader();
      channel.answerJoin(stepped("view"));
      const chart = store.getView().chart;
      if (chart === null) throw new Error("not ready");
      expect(chart.rawRows).toBe("none");
      expect(chartData(chart)).toBe(chart.output);
      expect(loads).toEqual([]);

      // A cell edit by someone else cannot be applied to rows this viewer does not have.
      channel.applied(cellApplied(3, 150));
      expect(channel.joins).toHaveLength(2);
      expect(channel.joinPayloads.at(-1)).toEqual({ chartId });
      const fresh = {
        ...output,
        rows: [{ id: march, data: { [month]: "March", [visits]: 150, [doubled]: 300 } }],
      };
      channel.answerJoin({ ...stepped("view", 3), output: fresh });
      const updated = store.getView().chart;
      expect(updated && chartData(updated)).toEqual(fresh);

      // Allowed to edit now: a new snapshot, then the raw rows.
      channel.handlers?.accessChanged({ chartId, level: "edit" });
      expect(channel.joins).toHaveLength(3);
      channel.answerJoin(stepped("edit", 3));
      expect(loads).toHaveLength(1);
    });

    it("names the step that cannot run", () => {
      const store = readyStore();
      channel.handlers?.datasetUpdated({ datasetId, datasetRevision: 2, reason: "pipeline" });
      const broken = [{ type: "rename", id: randomUUID(), columnId: randomUUID(), name: "x" }];
      // Rows included, as when the steps were saved without output (a test of the local run).
      channel.answerJoin(snapshot({ datasetRevision: 2, pipeline: broken }));
      const failed = store.getView().chart;
      expect(failed && chartData(failed)).toMatchObject({ ok: false, error: { stepIndex: 0 } });
    });
  });

  it("loads a full snapshot after a switch and takes the new dataset's lower revision", () => {
    const store = readyStore();
    channel.applied(cellApplied(2, 10));
    channel.applied(cellApplied(3, 30));
    const other = randomUUID();
    const amount = randomUUID();
    channel.handlers?.datasetUpdated({
      datasetId: other,
      datasetRevision: 1,
      reason: "switch",
      chartId,
    });
    // A full join: the old dataset's revision 3 means nothing for the new one.
    expect(channel.joinPayloads.at(-1)).toEqual({ chartId });
    const switched = snapshot({ datasetRevision: 1 });
    channel.answerJoin({
      ...switched,
      chart: {
        ...switched.chart,
        dataset: { id: other, name: "Orders", readOnly: false, source: null },
      },
      columns: [{ id: amount, name: "Amount", type: "number" }],
      rows: [{ id: march, data: { [amount]: 5 } }],
    });
    expect(store.getView().chart?.datasetName).toBe("Orders");
    // The next edit of the new dataset is its revision 2, applied in order.
    channel.applied({
      opId: randomUUID(),
      scope: "dataset",
      scopeId: other,
      kind: "setCell",
      target: { datasetId: other, rowId: march, columnId: amount },
      value: 7,
      revision: 2,
      authorId: otherUser,
    });
    expect(store.getView().chart?.rows[0]?.data[amount]).toBe(7);
    expect(channel.joins).toHaveLength(2);
  });

  it("detects a gap in the dataset revision separately from the chart revision", () => {
    const store = readyStore();
    channel.applied(cellApplied(2, 10));
    expect(store.getView().chart?.rows[0]?.data[visits]).toBe(10);
    channel.applied(cellApplied(4, 40));
    expect(channel.joins).toHaveLength(2);
  });

  it("applies only operations above the snapshot's revision when they arrive before it", () => {
    const store = openStore();
    channel.applied(titleApplied(5, "Old"));
    channel.applied(titleApplied(6, "New"));
    channel.answerJoin(snapshot({ revision: 5, title: "Old" }));
    expect(store.getView().chart?.title).toBe("New");
    expect(channel.joins).toHaveLength(1);
  });

  it("ignores operations for another chart or dataset", () => {
    const store = readyStore();
    channel.applied({ ...titleApplied(1, "Elsewhere"), scopeId: randomUUID() });
    channel.applied({ ...cellApplied(2, 5), scopeId: randomUUID() });
    expect(store.getView().chart?.title).toBe("Monthly visits");
    expect(store.getView().chart?.rows[0]?.data[visits]).toBe(170);
  });

  it("sends an emptied cell as null, the one stored form of an empty cell", () => {
    const store = readyStore();
    store.edit({ kind: "setCell", rowId: march, columnId: month, value: "" });
    expect(channel.lastSubmit().op.value).toBeNull();
    expect(store.getView().chart?.rows[0]?.data[month]).toBeNull();
  });

  it("refuses values the shared schema rejects without queueing them", () => {
    const store = readyStore();
    const result = store.edit({ kind: "setField", target: "title", value: "" });
    expect(result.ok).toBe(false);
    expect(channel.submits).toHaveLength(0);
    expect(store.getView().pendingCount).toBe(0);
  });

  it("refuses edits from a view-only user", () => {
    const store = openStore();
    channel.answerJoin({ ...snapshot(), level: "view" });
    expect(store.getView().level).toBe("view");
    expect(store.edit({ kind: "setField", target: "title", value: "Nope" })).toEqual({
      ok: false,
      error: "You can only view this chart.",
    });
    expect(channel.submits).toHaveLength(0);
  });

  it("mirrors the pending queue to storage and clears it once acknowledged", () => {
    const store = readyStore();
    store.edit({ kind: "setField", target: "title", value: "Stored" });
    const stored = JSON.parse(storage.getItem(pendingStorageKey(me, chartId)) ?? "[]") as unknown[];
    expect(stored).toEqual([channel.lastSubmit().op]);
    const { op, ack } = channel.lastSubmit();
    ack({ ok: true, opId: op.opId, revision: 1 });
    expect(storage.getItem(pendingStorageKey(me, chartId))).toBeNull();
  });

  it("restores a mirrored queue after a reload and sends it again with the original opIds", () => {
    const first = readyStore();
    first.edit({ kind: "setField", target: "title", value: "Before reload" });
    const original = channel.lastSubmit().op;
    first.stop();

    channel = new FakeChannel();
    const reloaded = openStore();
    // Shown at once, sent only after the join succeeds.
    expect(reloaded.getView().pendingCount).toBe(1);
    expect(channel.submits).toHaveLength(0);
    channel.answerJoin();
    expect(reloaded.getView().chart?.title).toBe("Before reload");
    expect(channel.submits.map((s) => s.op)).toEqual([original]);
  });

  it("never restores or sends a queue another user left in the tab", () => {
    const first = readyStore();
    first.edit({ kind: "setField", target: "title", value: "Left by me" });
    first.stop();

    channel = new FakeChannel();
    const next = openStore(otherUser);
    expect(next.getView().pendingCount).toBe(0);
    channel.answerJoin();
    expect(next.getView().chart?.title).toBe("Monthly visits");
    expect(channel.submits).toHaveLength(0);
    // The other user's queue is kept under its own key and is not overwritten.
    expect(storage.getItem(pendingStorageKey(me, chartId))).not.toBeNull();
    expect(storage.getItem(pendingStorageKey(otherUser, chartId))).toBeNull();
  });

  it("clears mirrored queues on sign-out and keeps only the signed-in user's on sign-in", () => {
    storage.setItem(pendingStorageKey(me, chartId), "[]");
    storage.setItem(pendingStorageKey(otherUser, chartId), "[]");
    storage.setItem("unrelated", "kept");
    clearPendingEdits(storage, otherUser);
    expect([...storage.items.keys()].sort()).toEqual(
      [pendingStorageKey(otherUser, chartId), "unrelated"].sort(),
    );
    clearPendingEdits(storage, null);
    expect([...storage.items.keys()]).toEqual(["unrelated"]);
  });

  it("ignores stored operations for other charts and malformed entries", () => {
    storage.setItem(
      pendingStorageKey(me, chartId),
      JSON.stringify([{ opId: "x" }, { ...titleApplied(1, "x"), chartId: randomUUID() }]),
    );
    const store = readyStore();
    expect(store.getView().pendingCount).toBe(0);
  });

  it("shows not found for an unknown chart and for a chart in another workspace", () => {
    const unknown = openStore();
    channel.joins[0]?.({ ok: false, code: "not_found" });
    expect(unknown.getView().status).toBe("not_found");

    channel = new FakeChannel();
    const elsewhere = openStore();
    const base = snapshot();
    channel.answerJoin({ ...base, chart: { ...base.chart, workspaceId: randomUUID() } });
    expect(elsewhere.getView().status).toBe("not_found");
    expect(elsewhere.getView().chart).toBeNull();
  });

  it("rejoins after a reconnect and leaves the chart on stop", () => {
    const store = readyStore();
    channel.online = false;
    channel.handlers?.disconnected();
    expect(store.getView().connection).toBe("reconnecting");
    channel.online = true;
    channel.handlers?.connected();
    expect(store.getView().connection).toBe("online");
    expect(channel.joins).toHaveLength(2);
    channel.answerJoin(snapshot({ revision: 7, title: "After reconnect" }));
    expect(store.getView().chart?.title).toBe("After reconnect");
    store.stop();
    expect(channel.leaves).toBe(1);
    expect(channel.handlers).toBeNull();
  });

  describe("row edits", () => {
    function rowApplied(
      kind: "insertRow" | "deleteRow",
      revision: number,
      target: Record<string, unknown>,
      value: unknown = null,
    ): OpAppliedPayload {
      return {
        opId: randomUUID(),
        scope: "dataset",
        scopeId: datasetId,
        kind,
        target: { datasetId, ...target },
        value,
        revision,
        authorId: otherUser,
      } as OpAppliedPayload;
    }

    it("inserts a row optimistically after its anchor, or first, as an insertRow operation", () => {
      const store = readyStore();
      const april = randomUUID();
      const first = randomUUID();
      const values = { [month]: "April", [visits]: 155 };
      expect(store.edit({ kind: "insertRow", rowId: april, afterRowId: march, values })).toEqual({
        ok: true,
      });
      expect(store.edit({ kind: "insertRow", rowId: first, afterRowId: null, values: {} })).toEqual(
        { ok: true },
      );
      expect(store.getView().chart?.rows.map((row) => row.id)).toEqual([first, march, april]);
      // Columns the insert leaves out show empty.
      expect(store.getView().chart?.rows[0]?.data).toEqual({ [month]: null, [visits]: null });
      expect(channel.submits[0]?.op).toMatchObject({
        scope: "dataset",
        kind: "insertRow",
        baseRevision: 1,
        target: { datasetId, rowId: april, afterRowId: march },
        value: values,
      });

      const insert = channel.submits[0];
      insert?.ack({ ok: true, opId: insert.op.opId, revision: 2 });
      expect(store.getConfirmed()?.rows.map((row) => row.id)).toEqual([march, april]);
    });

    it("deletes a row optimistically and applies others' inserts and deletes in order", () => {
      const store = readyStore();
      const april = randomUUID();
      channel.applied(rowApplied("insertRow", 2, { rowId: april, afterRowId: march }, {}));
      expect(store.getConfirmed()?.rows.map((row) => row.id)).toEqual([march, april]);

      expect(store.edit({ kind: "deleteRow", rowId: march })).toEqual({ ok: true });
      expect(store.getView().chart?.rows.map((row) => row.id)).toEqual([april]);
      expect(channel.lastSubmit().op).toMatchObject({
        kind: "deleteRow",
        target: { datasetId, rowId: march },
        value: null,
      });

      channel.applied(rowApplied("deleteRow", 3, { rowId: april }));
      expect(store.getView().chart?.rows).toEqual([]);
    });

    it("drops a rejected insert and says the row it followed was deleted", () => {
      const store = readyStore();
      const april = randomUUID();
      store.edit({ kind: "insertRow", rowId: april, afterRowId: march, values: {} });
      const { op, ack } = channel.lastSubmit();
      ack({ ok: false, opId: op.opId, code: "target_missing" });
      expect(store.getView().chart?.rows.map((row) => row.id)).toEqual([march]);
      expect(store.getView().message).toBe(
        "Couldn’t save the new row: the row it followed was deleted.",
      );
    });

    it("names the deleted row when a delete is refused", () => {
      const store = readyStore();
      store.edit({ kind: "deleteRow", rowId: march });
      const { op, ack } = channel.lastSubmit();
      ack({ ok: false, opId: op.opId, code: "target_missing" });
      expect(store.getView().message).toBe(
        "Couldn’t save the deletion of March: the row no longer exists.",
      );
    });

    it("refuses cell and row edits on a read-only dataset but not chart settings", () => {
      const store = openStore();
      const readOnly = snapshot();
      readOnly.chart.dataset.readOnly = true;
      channel.answerJoin(readOnly);
      expect(store.getView().chart?.datasetReadOnly).toBe(true);
      const refused = {
        ok: false,
        error: "This dataset comes from a public source and can’t be edited.",
      };
      expect(store.edit({ kind: "setCell", rowId: march, columnId: visits, value: 1 })).toEqual(
        refused,
      );
      expect(
        store.edit({ kind: "insertRow", rowId: randomUUID(), afterRowId: null, values: {} }),
      ).toEqual(refused);
      expect(store.edit({ kind: "deleteRow", rowId: march })).toEqual(refused);
      expect(channel.submits).toHaveLength(0);
      expect(store.edit({ kind: "setField", target: "title", value: "Still editable" })).toEqual({
        ok: true,
      });
    });
  });
});
