import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  ChartJoinAck,
  ChartJoinPayload,
  ChartLevel,
  OpAppliedPayload,
  OpSubmitAck,
  OpSubmitPayload,
} from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownSignOut } from "../auth/session";
import {
  RECONNECT_BACKOFF,
  backoffDelay,
  reconnectAfterShutdown,
  watchSession,
} from "../realtime/socket";
import { discardPendingEdits, pendingStorageKey, sessionEndedNotice } from "./pendingStorage";
import {
  ChartStore,
  PENDING_LIMIT,
  type ChartChannel,
  type ChartChannelHandlers,
  type PendingStorage,
} from "./store";

const workspaceId = randomUUID();
const chartId = randomUUID();
const datasetId = randomUUID();
const month = randomUUID();
const visits = randomUUID();
const march = randomUUID();
const april = randomUUID();
const me = randomUUID();
const otherUser = randomUUID();

function snapshot(overrides: { revision?: number; datasetRevision?: number; title?: string } = {}) {
  return {
    chartId,
    chart: {
      id: chartId,
      workspaceId,
      title: overrides.title ?? "Monthly visits",
      type: "bar",
      dataset: { id: datasetId, name: "Sample data", readOnly: false, source: null },
    },
    config: {},
    revision: overrides.revision ?? 0,
    datasetRevision: overrides.datasetRevision ?? 1,
    columns: [
      { id: month, name: "Month", type: "string" },
      { id: visits, name: "Visits", type: "number" },
    ],
    rows: [
      { id: march, data: { [month]: "March", [visits]: 170 } },
      { id: april, data: { [month]: "April", [visits]: 155 } },
    ],
    pipeline: [],
    pipelineVersion: 0,
    output: null,
    level: "edit",
  };
}

/** A fake socket connection: records joins and submissions, and delivers server events. */
class FakeChannel implements ChartChannel {
  online = true;
  joins: { payload: ChartJoinPayload; ack: (ack: ChartJoinAck) => void }[] = [];
  submits: { op: OpSubmitPayload; ack: (ack: OpSubmitAck) => void }[] = [];
  handlers: ChartChannelHandlers | null = null;

  connected() {
    return this.online;
  }

  join(payload: ChartJoinPayload, ack: (ack: ChartJoinAck) => void) {
    // Like the real channel: nothing is sent while disconnected.
    if (this.online) this.joins.push({ payload, ack });
  }

  leave() {}

  submit(op: OpSubmitPayload, ack: (ack: OpSubmitAck) => void) {
    if (this.online) this.submits.push({ op, ack });
  }

  listen(handlers: ChartChannelHandlers) {
    this.handlers = handlers;
    return () => {
      this.handlers = null;
    };
  }

  lastJoin() {
    const last = this.joins.at(-1);
    if (last === undefined) throw new Error("no chart:join sent");
    return last;
  }

  answerWithSnapshot(payload: object = snapshot(), level: ChartLevel = "edit") {
    this.handlers?.snapshot(payload);
    this.lastJoin().ack({ ok: true, chartId, level });
  }

  answerWithReplay(replay: object, level: ChartLevel = "edit") {
    this.handlers?.replay({ chartId, source: null, ...replay });
    this.lastJoin().ack({ ok: true, chartId, level });
  }

  drop() {
    this.online = false;
    this.handlers?.disconnected();
  }

  restore() {
    this.online = true;
    this.handlers?.connected();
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

function titleOp(revision: number, value: string, opId: string = randomUUID()): OpAppliedPayload {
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

function cellOp(
  revision: number,
  value: number,
  rowId = march,
  opId: string = randomUUID(),
): OpAppliedPayload {
  return {
    opId,
    scope: "dataset",
    scopeId: datasetId,
    kind: "setCell",
    target: { datasetId, rowId, columnId: visits },
    value,
    revision,
    authorId: otherUser,
  };
}

let channel: FakeChannel;
let storage: MemoryStorage;
let clock: number;
let timers: { task: () => void; at: number }[];

function readyStore(): ChartStore {
  const store = new ChartStore({
    chartId,
    userId: me,
    workspaceId,
    channel,
    storage,
    now: () => clock,
    schedule: (task, ms) => {
      const timer = { task, at: clock + ms };
      timers.push(timer);
      return () => {
        timers = timers.filter((t) => t !== timer);
      };
    },
  });
  store.start();
  channel.answerWithSnapshot();
  return store;
}

/** Moves the fake clock forward and runs the timers that came due. */
function advance(ms: number) {
  clock += ms;
  const due = timers.filter((t) => t.at <= clock);
  timers = timers.filter((t) => t.at > clock);
  for (const timer of due) timer.task();
}

function editTitle(store: ChartStore, value: string) {
  return store.edit({ kind: "setField", target: "title", value });
}

function editCell(store: ChartStore, value: number, rowId = march) {
  return store.edit({ kind: "setCell", rowId, columnId: visits, value });
}

function stored(): OpSubmitPayload[] {
  return JSON.parse(storage.getItem(pendingStorageKey(me, chartId)) ?? "[]") as OpSubmitPayload[];
}

beforeEach(() => {
  channel = new FakeChannel();
  storage = new MemoryStorage();
  clock = 0;
  timers = [];
});

describe("reconnect", () => {
  it("rejoins with its revisions, applies the replay, then resends the queue in order with the original opIds", () => {
    const store = readyStore();
    // Sent, but the connection drops before the ack.
    editTitle(store, "Sent before the drop");
    const inFlight = channel.submits[0]?.op;
    channel.drop();
    expect(store.getView().connection).toBe("reconnecting");

    // Still editable offline: queued, shown, mirrored, not sent.
    expect(editCell(store, 300)).toEqual({ ok: true });
    expect(editTitle(store, "Written offline")).toEqual({ ok: true });
    expect(channel.submits).toHaveLength(1);
    expect(store.getView().pendingCount).toBe(3);
    expect(store.getView().chart?.title).toBe("Written offline");
    expect(stored()).toHaveLength(3);
    const queue = stored();
    expect(queue[0]).toEqual(inFlight);

    channel.restore();
    expect(channel.lastJoin().payload).toEqual({
      chartId,
      sinceRevision: 0,
      sinceDatasetRevision: 1,
    });
    // Nothing is resent before the replay and the join ack.
    expect(channel.submits).toHaveLength(1);
    channel.answerWithReplay({
      chartOps: [titleOp(1, "Someone else"), titleOp(2, "Someone else again")],
      datasetOps: [cellOp(2, 10, april)],
      revision: 2,
      datasetRevision: 2,
    });
    expect(store.getConfirmed()).toMatchObject({ title: "Someone else again" });
    expect(store.getConfirmed()?.rows[1]?.data[visits]).toBe(10);
    expect(store.getView().connection).toBe("online");

    const resent = channel.submits.slice(1).map((s) => s.op);
    expect(resent).toEqual(queue);
    expect(resent.map((op) => op.opId)).toEqual(queue.map((op) => op.opId));

    // Acknowledged at new revisions: confirmed, queue and mirror empty.
    channel.submits[1]?.ack({ ok: true, opId: queue[0]?.opId ?? "", revision: 3 });
    channel.submits[2]?.ack({ ok: true, opId: queue[1]?.opId ?? "", revision: 3 });
    channel.submits[3]?.ack({ ok: true, opId: queue[2]?.opId ?? "", revision: 4 });
    expect(store.getView().pendingCount).toBe(0);
    expect(store.getConfirmed()?.title).toBe("Written offline");
    expect(store.getConfirmed()?.rows[0]?.data[visits]).toBe(300);
    expect(storage.getItem(pendingStorageKey(me, chartId))).toBeNull();
  });

  it("does not apply an already-committed operation twice", () => {
    const store = readyStore();
    editTitle(store, "Committed before the drop");
    editCell(store, 400);
    const [title, cell] = channel.submits.map((s) => s.op);
    channel.drop();
    channel.restore();

    // The replay carries the user's own committed operation: it leaves the queue and is not
    // resent; the other one is.
    channel.answerWithReplay({
      chartOps: [{ ...titleOp(1, "Committed before the drop", title?.opId), authorId: me }],
      datasetOps: [],
      revision: 1,
      datasetRevision: 1,
    });
    expect(store.getView().pendingCount).toBe(1);
    expect(channel.submits.slice(2).map((s) => s.op)).toEqual([cell]);
    const afterReplay = store.getConfirmed();
    // A late op:applied for it changes nothing.
    channel.handlers?.applied({ ...titleOp(1, "Committed before the drop", title?.opId) });
    expect(store.getConfirmed()).toBe(afterReplay);

    // After a snapshot instead, the resent operation gets its original ack, which changes nothing.
    channel.drop();
    channel.restore();
    channel.answerWithSnapshot(snapshot({ revision: 1, datasetRevision: 2, title: "Committed" }));
    const resent = channel.submits.at(-1);
    expect(resent?.op).toEqual(cell);
    const confirmed = store.getConfirmed();
    resent?.ack({ ok: true, opId: cell?.opId ?? "", revision: 2 });
    expect(store.getConfirmed()).toBe(confirmed);
    expect(store.getView().pendingCount).toBe(0);
    // No resync was needed.
    expect(channel.joins).toHaveLength(3);
  });

  it("asks for a full snapshot when a replay does not continue from its revisions", () => {
    const store = readyStore();
    channel.drop();
    channel.restore();
    // Revision 1 is missing.
    channel.handlers?.replay({
      source: null,
      chartId,
      chartOps: [titleOp(2, "Two")],
      datasetOps: [],
      revision: 2,
      datasetRevision: 1,
    });
    expect(channel.lastJoin().payload).toEqual({ chartId });
    expect(store.getConfirmed()?.title).toBe("Monthly visits");
    channel.answerWithSnapshot(snapshot({ revision: 2, title: "Two" }));
    expect(store.getConfirmed()?.title).toBe("Two");
  });

  it("recovers with a replay after a failed rejoin, on Retry or on the next reconnect", () => {
    const store = readyStore();
    channel.drop();
    editTitle(store, "Offline");
    channel.restore();
    channel.lastJoin().ack({ ok: false, code: "unavailable" });
    expect(store.getView().status).toBe("failed");
    store.retry();
    expect(channel.lastJoin().payload).toEqual({
      chartId,
      sinceRevision: 0,
      sinceDatasetRevision: 1,
    });
    channel.answerWithReplay({ chartOps: [], datasetOps: [], revision: 0, datasetRevision: 1 });
    expect(store.getView().status).toBe("ready");
    expect(channel.submits.map((s) => s.op.value)).toEqual(["Offline"]);
    // Failing again, then reconnecting while failed, also ends ready with the queue resent.
    channel.drop();
    channel.restore();
    channel.lastJoin().ack({ ok: false, code: "unavailable" });
    expect(store.getView().status).toBe("failed");
    channel.drop();
    channel.restore();
    channel.answerWithReplay({ chartOps: [], datasetOps: [], revision: 0, datasetRevision: 1 });
    expect(store.getView().status).toBe("ready");
    expect(channel.submits.map((s) => s.op.value)).toEqual(["Offline", "Offline"]);
    expect(store.getView().pendingCount).toBe(1);
  });
  it("catches up on a revision gap through the same rejoin and replay", () => {
    const store = readyStore();
    channel.handlers?.applied(titleOp(1, "One"));
    channel.handlers?.applied(titleOp(3, "Three"));
    expect(channel.lastJoin().payload).toEqual({
      chartId,
      sinceRevision: 1,
      sinceDatasetRevision: 1,
    });
    channel.handlers?.applied(titleOp(4, "Four"));
    channel.answerWithReplay({
      chartOps: [titleOp(2, "Two"), titleOp(3, "Three")],
      datasetOps: [],
      revision: 3,
      datasetRevision: 1,
    });
    // The operation held during the rejoin applies on top of the replay.
    expect(store.getConfirmed()?.title).toBe("Four");
  });

  it(`blocks edit ${PENDING_LIMIT + 1} while offline and resumes once the queue is saved`, () => {
    const store = readyStore();
    channel.drop();
    for (let i = 0; i < PENDING_LIMIT; i += 1) {
      expect(editCell(store, i)).toEqual({ ok: true });
    }
    expect(editTitle(store, "One too many")).toEqual({
      ok: false,
      error: "Editing is paused until your waiting edits are saved.",
    });
    const view = store.getView();
    expect(view.paused).toBe(true);
    expect(view.pendingCount).toBe(PENDING_LIMIT);
    expect(view.chart?.title).toBe("Monthly visits");
    expect(stored()).toHaveLength(PENDING_LIMIT);

    channel.restore();
    channel.answerWithReplay({ chartOps: [], datasetOps: [], revision: 0, datasetRevision: 1 });
    // Sent at the server's rate: a burst of 30, then 10 a second.
    expect(channel.submits).toHaveLength(30);
    advance(1000);
    expect(channel.submits).toHaveLength(40);
    // One more every 100 ms after that.
    for (let i = 0; i < 60; i += 1) advance(100);
    expect(channel.submits).toHaveLength(PENDING_LIMIT);
    expect(channel.submits.map((s) => s.op)).toEqual(stored());
    channel.submits[0]?.ack({ ok: true, opId: channel.submits[0].op.opId, revision: 2 });
    expect(store.getView().paused).toBe(false);
    expect(editTitle(store, "Room again")).toEqual({ ok: true });
  });

  it("says how many resent edits were rejected and why the latest one was", () => {
    const store = readyStore();
    channel.drop();
    editCell(store, 1, march);
    editTitle(store, "Kept");
    editCell(store, 2, april);
    editCell(store, 3, april);
    channel.restore();
    channel.answerWithReplay({ chartOps: [], datasetOps: [], revision: 0, datasetRevision: 1 });
    const [first, second, third, fourth] = channel.submits;
    first?.ack({ ok: false, opId: first.op.opId, code: "target_missing" });
    expect(store.getView().message).toBe(
      "Couldn’t save Visits for March: the row no longer exists.",
    );
    third?.ack({ ok: false, opId: third.op.opId, code: "unavailable" });
    // Also arrives as op:rejected; counted once.
    channel.handlers?.rejected({ opId: third?.op.opId ?? null, code: "unavailable" });
    fourth?.ack({ ok: false, opId: fourth.op.opId, code: "forbidden" });
    expect(store.getView().message).toBe(
      "3 edits weren’t saved. Latest: Couldn’t save Visits for April: you can only view this chart.",
    );
    second?.ack({ ok: true, opId: second.op.opId, revision: 1 });
    expect(store.getView().pendingCount).toBe(0);
    expect(store.getConfirmed()?.title).toBe("Kept");
    store.dismissMessage();
    expect(store.getView().message).toBeNull();
  });

  it("applies an edit once when its ack was lost and it is resent with the same opId", () => {
    const store = readyStore();
    editTitle(store, "Saved once");
    // Committed at revision 1, but the connection drops before the ack arrives.
    const op = channel.submits[0]?.op;
    channel.drop();
    channel.restore();
    channel.answerWithSnapshot(snapshot({ revision: 1, title: "Saved once" }));
    const resent = channel.submits[1];
    expect(resent?.op).toEqual(op);
    const confirmed = store.getConfirmed();
    // The server answers the already-committed opId with its original ack.
    resent?.ack({ ok: true, opId: op?.opId ?? "", revision: 1 });
    channel.handlers?.applied({ ...titleOp(1, "Saved once", op?.opId), authorId: me });
    expect(store.getConfirmed()).toBe(confirmed);
    expect(store.getView()).toMatchObject({ pendingCount: 0, chart: { title: "Saved once" } });
    expect(channel.joins).toHaveLength(2);
    // The confirmed revision advanced once: the next edit is based on revision 1.
    editTitle(store, "Next");
    expect(channel.submits[2]?.op.baseRevision).toBe(1);
  });

  describe("recovery", () => {
    it("holds op:applied that arrive during a replay and applies them after it, in revision order", () => {
      const store = readyStore();
      editTitle(store, "Mine");
      channel.drop();
      channel.restore();
      // Live updates newer than the replay arrive first, out of order.
      channel.handlers?.applied(titleOp(3, "Three"));
      channel.handlers?.applied(cellOp(3, 30));
      channel.handlers?.applied(titleOp(2, "Two"));
      expect(store.getConfirmed()?.title).toBe("Monthly visits");
      expect(channel.joins).toHaveLength(2);
      expect(channel.submits).toHaveLength(1);

      channel.answerWithReplay({
        chartOps: [titleOp(1, "One")],
        datasetOps: [cellOp(2, 20)],
        revision: 1,
        datasetRevision: 2,
      });
      expect(store.getConfirmed()?.title).toBe("Three");
      expect(store.getConfirmed()?.rows[0]?.data[visits]).toBe(30);
      expect(channel.joins).toHaveLength(2);
      // Then the queue is resent.
      expect(channel.submits.map((s) => s.op.value)).toEqual(["Mine", "Mine"]);
      // Nothing else is missing: the next live update applies directly.
      channel.handlers?.applied(titleOp(4, "Four"));
      expect(store.getConfirmed()?.title).toBe("Four");
    });

    it("discards a replay with a gap or a duplicate and resends the queue only after a fresh snapshot", () => {
      const invalid = [
        // Dataset revision 2 is missing.
        {
          chartOps: [titleOp(1, "One")],
          datasetOps: [cellOp(3, 9)],
          revision: 1,
          datasetRevision: 3,
        },
        // Chart revision 1 appears twice.
        {
          chartOps: [titleOp(1, "One"), titleOp(1, "One again")],
          datasetOps: [],
          revision: 2,
          datasetRevision: 1,
        },
      ];
      for (const replay of invalid) {
        channel = new FakeChannel();
        storage = new MemoryStorage();
        const store = readyStore();
        channel.drop();
        editTitle(store, "Offline");
        channel.restore();
        const rejoin = channel.lastJoin();
        channel.handlers?.replay({ chartId, source: null, ...replay });
        // Nothing from it is applied; a join without revisions asks for a snapshot.
        expect(store.getConfirmed()?.title).toBe("Monthly visits");
        expect(store.getConfirmed()?.rows[0]?.data[visits]).toBe(170);
        expect(channel.lastJoin().payload).toEqual({ chartId });
        // The discarded replay's join ack does not resend the queue.
        rejoin.ack({ ok: true, chartId, level: "edit" });
        expect(channel.submits).toHaveLength(0);
        channel.answerWithSnapshot(snapshot({ revision: 2, datasetRevision: 3, title: "One" }));
        expect(store.getConfirmed()?.title).toBe("One");
        expect(channel.submits.map((s) => s.op.value)).toEqual(["Offline"]);
      }
    });

    it("skips held duplicates: its own operation, a repeated opId, and revisions the replay included", () => {
      const store = readyStore();
      editTitle(store, "Mine");
      const mine = channel.submits[0]?.op.opId;
      channel.drop();
      channel.restore();
      const two = titleOp(2, "Two");
      channel.handlers?.applied({ ...titleOp(1, "Mine", mine), authorId: me });
      channel.handlers?.applied(two);
      channel.handlers?.applied(two);
      channel.handlers?.applied(titleOp(3, "Three"));
      channel.answerWithReplay({
        chartOps: [{ ...titleOp(1, "Mine", mine), authorId: me }, two],
        datasetOps: [],
        revision: 2,
        datasetRevision: 1,
      });
      expect(store.getConfirmed()?.title).toBe("Three");
      expect(store.getView().pendingCount).toBe(0);
      // Its own committed operation is not resent, and no resync was needed.
      expect(channel.submits).toHaveLength(1);
      expect(channel.joins).toHaveLength(2);
      editTitle(store, "Next");
      expect(channel.submits[1]?.op.baseRevision).toBe(3);
    });

    it("asks for a fresh snapshot when a gap remains after the held operations, and holds again", () => {
      const store = readyStore();
      channel.drop();
      editTitle(store, "Offline");
      channel.restore();
      const rejoin = channel.lastJoin();
      // Revision 2 never arrives.
      channel.handlers?.applied(titleOp(3, "Three"));
      channel.handlers?.replay({
        source: null,
        chartId,
        chartOps: [titleOp(1, "One")],
        datasetOps: [],
        revision: 1,
        datasetRevision: 1,
      });
      rejoin.ack({ ok: true, chartId, level: "edit" });
      expect(store.getConfirmed()?.title).toBe("One");
      expect(channel.joins).toHaveLength(3);
      expect(channel.lastJoin().payload).toEqual({ chartId });
      expect(channel.submits).toHaveLength(0);

      // Held again until the snapshot, then applied above it.
      channel.handlers?.applied(titleOp(4, "Four"));
      expect(store.getConfirmed()?.title).toBe("One");
      channel.answerWithSnapshot(snapshot({ revision: 3, title: "Three" }));
      expect(store.getConfirmed()?.title).toBe("Four");
      expect(channel.joins).toHaveLength(3);
      expect(channel.submits.map((s) => s.op.value)).toEqual(["Offline"]);
    });
  });

  describe("access changes", () => {
    it("discards the queue with a count and goes view-only when a rejoin comes back at view", () => {
      const store = readyStore();
      channel.drop();
      editTitle(store, "Offline 1");
      editTitle(store, "Offline 2");
      channel.restore();
      channel.answerWithReplay(
        { chartOps: [], datasetOps: [], revision: 0, datasetRevision: 1 },
        "view",
      );
      const view = store.getView();
      expect(view.level).toBe("view");
      expect(view.pendingCount).toBe(0);
      expect(view.chart?.title).toBe("Monthly visits");
      expect(view.message).toBe("2 edits weren’t saved: you can now only view this chart.");
      expect(channel.submits).toHaveLength(0);
      expect(storage.getItem(pendingStorageKey(me, chartId))).toBeNull();
      expect(editTitle(store, "Nope")).toEqual({
        ok: false,
        error: "You can only view this chart.",
      });
    });

    it("discards the queue and goes view-only on access:changed view", () => {
      const store = readyStore();
      editTitle(store, "Waiting for an ack");
      channel.handlers?.accessChanged({ chartId, level: "view" });
      expect(store.getView()).toMatchObject({
        level: "view",
        pendingCount: 0,
        message: "1 edit wasn’t saved: you can now only view this chart.",
      });
      // Another chart's change is ignored.
      channel.handlers?.accessChanged({ chartId: randomUUID(), level: "none" });
      expect(store.getView().status).toBe("ready");
    });

    it("discards the queue and shows access denied on access:changed none", () => {
      const store = readyStore();
      editTitle(store, "Lost");
      editCell(store, 5);
      channel.handlers?.accessChanged({ chartId, level: "none" });
      expect(store.getView()).toMatchObject({
        status: "not_found",
        level: null,
        pendingCount: 0,
        message: "2 edits weren’t saved: you no longer have access to this chart.",
      });
      expect(storage.getItem(pendingStorageKey(me, chartId))).toBeNull();
    });

    it("discards the queue and shows access denied when a rejoin is refused", () => {
      const store = readyStore();
      channel.drop();
      editTitle(store, "Offline");
      channel.restore();
      channel.lastJoin().ack({ ok: false, code: "not_found" });
      expect(store.getView()).toMatchObject({
        status: "not_found",
        pendingCount: 0,
        message: "1 edit wasn’t saved: you no longer have access to this chart.",
      });
      expect(channel.submits).toHaveLength(0);
    });
  });
});

/** A socket for `watchSession`: an event emitter with Socket.IO's `active` and `connect`. */
class FakeSocket extends EventEmitter {
  active = true;
  connects = 0;
  connect() {
    this.connects += 1;
    this.active = true;
  }
}

describe("session end", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** What the auth provider does when the session ends: discard with a count, then sign in. */
  function watch(socket: FakeSocket, signOut = ownSignOut(() => Promise.resolve(true))) {
    const notices: string[] = [];
    watchSession(
      socket as unknown as Socket,
      signOut.guard(() => {
        notices.push(sessionEndedNotice(discardPendingEdits(storage)));
      }),
    );
    return notices;
  }

  it("shows no session notice for this tab's own sign-out", async () => {
    const socket = new FakeSocket();
    // The logout route sends session:revoked to this tab's socket before it replies.
    const signOut = ownSignOut(() => {
      socket.emit("session:revoked", {});
      return Promise.resolve(true);
    });
    const notices = watch(socket, signOut);
    expect(await signOut.run()).toBe(true);
    socket.emit("session:revoked", {});
    expect(notices).toEqual([]);
  });

  it("reports a later server-ended session after a failed sign-out", async () => {
    const socket = new FakeSocket();
    let attempt = 0;
    const signOut = ownSignOut(() => {
      attempt += 1;
      return attempt === 1 ? Promise.resolve(false) : Promise.reject(new Error("offline"));
    });
    const notices = watch(socket, signOut);
    expect(await signOut.run()).toBe(false);
    await expect(signOut.run()).rejects.toThrow("offline");
    socket.emit("session:revoked", {});
    expect(notices).toEqual(["Your session ended. Sign in again to continue."]);
  });

  it("discards every mirrored queue with a count on session:revoked", () => {
    const store = readyStore();
    channel.drop();
    editTitle(store, "Offline 1");
    editCell(store, 9);
    storage.setItem(pendingStorageKey(me, randomUUID()), JSON.stringify([{}]));
    storage.setItem("unrelated", "kept");
    const socket = new FakeSocket();
    const notices = watch(socket);
    socket.emit("session:revoked", {});
    // Once only, even if the disconnect that follows reports it again.
    socket.emit("connect_error", new Error("unauthenticated"));
    expect(notices).toEqual([
      "Your session ended, so 3 unsaved edits were discarded. Sign in again to continue.",
    ]);
    expect([...storage.items.keys()]).toEqual(["unrelated"]);
  });

  it("treats a reconnect refused as unauthenticated as an ended session", () => {
    const socket = new FakeSocket();
    const notices = watch(socket);
    socket.active = false;
    socket.emit("connect_error", new Error("unauthenticated"));
    expect(notices).toEqual(["Your session ended. Sign in again to continue."]);
    expect(socket.connects).toBe(0);
  });

  it("retries a connection refused for another reason with backoff", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const socket = new FakeSocket();
    const notices = watch(socket);
    socket.active = false;
    socket.emit("connect_error", new Error("unavailable"));
    vi.advanceTimersByTime(999);
    expect(socket.connects).toBe(0);
    vi.advanceTimersByTime(1);
    expect(socket.connects).toBe(1);
    socket.active = false;
    socket.emit("connect_error", new Error("unavailable"));
    vi.advanceTimersByTime(2000);
    expect(socket.connects).toBe(2);
    expect(notices).toEqual([]);
  });

  it("backs off from 1 s to at most 30 s with jitter", () => {
    expect(RECONNECT_BACKOFF).toEqual({ minMs: 1000, maxMs: 30_000, jitter: 0.5 });
    const middle = () => 0.5;
    expect([0, 1, 2, 3, 4, 5, 10].map((attempt) => backoffDelay(attempt, middle))).toEqual([
      1000, 2000, 4000, 8000, 16_000, 30_000, 30_000,
    ]);
    expect(backoffDelay(2, () => 0)).toBe(2000);
    expect(backoffDelay(2, () => 1)).toBe(6000);
    expect(backoffDelay(0, () => 0)).toBe(1000);
    expect(backoffDelay(10, () => 1)).toBe(30_000);
  });
});

describe("server shutdown", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows Reconnecting at once, holds new edits, still takes acks, and resends after reconnecting", () => {
    const store = readyStore();
    editTitle(store, "Sent before");
    expect(channel.submits).toHaveLength(1);
    channel.handlers?.serverShutdown();
    expect(store.getView().connection).toBe("reconnecting");

    // Held, not sent: the instance is about to close.
    editCell(store, 180);
    expect(channel.submits).toHaveLength(1);
    // The operation sent before the shutdown is committed and acknowledged during the drain.
    const [sent] = channel.submits;
    sent?.ack({ ok: true, opId: sent.op.opId, revision: 1 });
    expect(store.getView().pendingCount).toBe(1);
    expect(stored().map((op) => op.kind)).toEqual(["setCell"]);

    channel.drop();
    channel.restore();
    channel.answerWithReplay({ chartOps: [], datasetOps: [], revision: 1, datasetRevision: 1 });
    expect(store.getView().connection).toBe("online");
    expect(channel.submits.map(({ op }) => op.kind)).toEqual(["setField", "setCell"]);
  });

  it("reconnects with backoff after the server's own disconnect, only after server:shutdown", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const socket = new FakeSocket();
    reconnectAfterShutdown(socket as unknown as Socket);
    // A disconnect the server asks for at other times (such as a revoked session) is final.
    socket.emit("disconnect", "io server disconnect");
    vi.advanceTimersByTime(30_000);
    expect(socket.connects).toBe(0);

    socket.emit("server:shutdown", {});
    socket.emit("disconnect", "io server disconnect");
    vi.advanceTimersByTime(999);
    expect(socket.connects).toBe(0);
    vi.advanceTimersByTime(1);
    expect(socket.connects).toBe(1);

    // Once connected, the next shutdown starts from the first delay again.
    socket.emit("connect");
    socket.emit("server:shutdown", {});
    socket.emit("disconnect", "io server disconnect");
    vi.advanceTimersByTime(1000);
    expect(socket.connects).toBe(2);
  });
});
