import {
  chartSnapshotPayloadSchema,
  opSubmitPayloadSchema,
  type CellValue,
  type ChartJoinAck,
  type ChartLevel,
  type ChartType,
  type DatasetColumn,
  type OpAppliedPayload,
  type OpRejectedPayload,
  type OpRejectionCode,
  type OpSubmitAck,
  type OpSubmitPayload,
  type SetFieldPath,
} from "@livecolab/shared";
import { pendingStorageKey } from "./pendingStorage";

// The client chart store (ARCHITECTURE.md section 4.5): confirmed state built only from
// snapshots and server-ordered operations, the user's pending operations on top of it, and the
// rendered state the editor shows.
//
// Not here yet (reconnect, a later task): `chart:join` with `sinceRevision` and `chart:replay`,
// resubmitting pending operations after a socket reconnect, the "Reconnecting…" status, the
// pending-queue cap, and handling `session:revoked` and `access:changed`. After a reconnect the
// store only rejoins and takes a fresh snapshot; a pending operation whose ack was lost in the
// disconnect stays pending until then.

export interface ChartRow {
  id: string;
  data: Readonly<Record<string, CellValue>>;
}

/** A chart and its dataset as the editor shows them. */
export interface ChartState {
  workspaceId: string;
  title: string;
  type: ChartType;
  /** Chart settings such as `axes` and `colorScheme`, keyed as in `setField` paths. */
  config: Readonly<Record<string, unknown>>;
  datasetId: string;
  datasetName: string;
  columns: readonly DatasetColumn[];
  rows: readonly ChartRow[];
}

export type ChartStatus = "loading" | "ready" | "not_found" | "failed";

/** What the editor renders. A new object after every change, so React sees each one. */
export interface ChartView {
  status: ChartStatus;
  /** The caller's level from the last snapshot; null before the first one. */
  level: Exclude<ChartLevel, "none"> | null;
  /** Confirmed state plus pending operations, in order. Null before the first snapshot. */
  chart: ChartState | null;
  pendingCount: number;
  /** A short notice about an edit that was not saved, naming the field and the reason. */
  message: string | null;
}

/** An edit as the editor asks for it; the store adds the IDs and the base revision. */
export type ChartEdit =
  | { kind: "setField"; target: SetFieldPath; value: unknown }
  | { kind: "setCell"; rowId: string; columnId: string; value: unknown };

export type EditResult = { ok: true } | { ok: false; error: string };

/** The socket events the store uses, so tests can drive it without a server. */
export interface ChartChannel {
  join(chartId: string, onAck: (ack: ChartJoinAck) => void): void;
  leave(chartId: string): void;
  submit(op: OpSubmitPayload, onAck: (ack: OpSubmitAck) => void): void;
  /** Subscribes to the chart events; returns the unsubscribe function. */
  listen(handlers: ChartChannelHandlers): () => void;
}

export interface ChartChannelHandlers {
  snapshot: (payload: unknown) => void;
  applied: (payload: OpAppliedPayload) => void;
  rejected: (payload: OpRejectedPayload) => void;
  /** The connection dropped and came back; the socket is no longer in the chart's room. */
  reconnected: () => void;
}

/** Where the pending queue is mirrored: `sessionStorage` in the browser. */
export type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface ChartStoreOptions {
  chartId: string;
  /** The signed-in user. The queue is mirrored under this user's key and restored only for them. */
  userId: string;
  /** The workspace in the page's address; a chart from another workspace counts as not found. */
  workspaceId: string;
  channel: ChartChannel;
  storage: PendingStorage | null;
  newOpId?: () => string;
}

/** A committed operation, from `op:applied` or from the ack of the user's own operation. */
type Committed = Pick<OpAppliedPayload, "opId" | "scope" | "scopeId" | "revision"> & Change;

type Change =
  | { kind: "setField"; target: SetFieldPath; value: unknown }
  | {
      kind: "setCell";
      target: { datasetId: string; rowId: string; columnId: string };
      value: CellValue;
    };

const FIELD_LABELS: Record<SetFieldPath, string> = {
  title: "the title",
  type: "the chart type",
  "axes.x.label": "the x-axis label",
  "axes.y.label": "the y-axis label",
  colorScheme: "the color scheme",
};

const REJECTION_REASONS: Record<OpRejectionCode, string> = {
  forbidden: "you can only view this chart",
  invalid: "the value isn’t allowed",
  stale_after_restore: "the chart was restored to an earlier version",
  target_missing: "the row no longer exists",
  rate_limited: "too many edits at once, so try again in a moment",
  unauthenticated: "your session ended",
  unavailable: "the server couldn’t save it, so try again",
};

const VIEW_ONLY = "You can only view this chart.";

/** `config` with `value` at `path`, copying objects along the way. */
function withPath(
  config: Readonly<Record<string, unknown>>,
  path: readonly string[],
  value: unknown,
): Record<string, unknown> {
  const [key, ...rest] = path;
  if (key === undefined) return { ...config };
  const child = config[key];
  const childObject =
    typeof child === "object" && child !== null && !Array.isArray(child)
      ? (child as Record<string, unknown>)
      : {};
  return { ...config, [key]: rest.length === 0 ? value : withPath(childObject, rest, value) };
}

function applyChange(state: ChartState, change: Change): ChartState {
  if (change.kind === "setCell") {
    const { datasetId, rowId, columnId } = change.target;
    if (datasetId !== state.datasetId) return state;
    return {
      ...state,
      rows: state.rows.map((row) =>
        row.id === rowId ? { ...row, data: { ...row.data, [columnId]: change.value } } : row,
      ),
    };
  }
  switch (change.target) {
    case "title":
      return { ...state, title: change.value as string };
    case "type":
      return { ...state, type: change.value as ChartType };
    default:
      return { ...state, config: withPath(state.config, change.target.split("."), change.value) };
  }
}

function readPending(
  storage: PendingStorage | null,
  userId: string,
  chartId: string,
): OpSubmitPayload[] {
  if (storage === null) return [];
  try {
    const stored: unknown = JSON.parse(storage.getItem(pendingStorageKey(userId, chartId)) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored.flatMap((item) => {
      const op = opSubmitPayloadSchema.safeParse(item).data;
      return op?.chartId === chartId ? [op] : [];
    });
  } catch {
    return [];
  }
}

/**
 * One open chart. `start()` subscribes and sends `chart:join`; `stop()` undoes it. React reads
 * it through `subscribe` and `getView` (`useSyncExternalStore`).
 *
 * - Confirmed state changes only from snapshots and committed operations, applied in revision
 *   order per scope (chart revision and dataset revision). A committed operation is applied
 *   once: its `opId` and revision are checked, so the user's own `op:applied` after its ack is
 *   ignored.
 * - A revision that is not the next one means something was missed: the store requests a
 *   resync (`chart:join` again, answered with a fresh snapshot) and holds later operations until
 *   the snapshot arrives.
 * - Pending operations are mirrored to `storage` under the signed-in user's key, so a reload
 *   keeps them and another user who signs in to the tab never restores or sends them. On load, the mirrored
 *   queue is shown at once and sent again, in order with the original `opId`s, after the first
 *   successful join; the server answers an already-committed `opId` with its original ack.
 * - A rejection drops the operation from the queue, re-renders from the confirmed state and the
 *   remaining pending operations, and sets a short message.
 */
export class ChartStore {
  private readonly chartId: string;
  private readonly userId: string;
  private readonly workspaceId: string;
  private readonly channel: ChartChannel;
  private readonly storage: PendingStorage | null;
  private readonly newOpId: () => string;

  private confirmed: ChartState | null = null;
  private revision = 0;
  private datasetRevision = 0;
  private pending: OpSubmitPayload[];
  /** Operations restored from storage, sent again after the first successful join. */
  private restored: OpSubmitPayload[];
  /** Committed operations applied since the last snapshot. */
  private readonly appliedOpIds = new Set<string>();
  /** Committed operations that arrived while a snapshot was awaited. */
  private held: Committed[] = [];
  private syncing = true;
  private status: ChartStatus = "loading";
  private level: ChartView["level"] = null;
  private message: string | null = null;
  private unlisten: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private view: ChartView;

  constructor(options: ChartStoreOptions) {
    this.chartId = options.chartId;
    this.userId = options.userId;
    this.workspaceId = options.workspaceId;
    this.channel = options.channel;
    this.storage = options.storage;
    this.newOpId = options.newOpId ?? (() => crypto.randomUUID());
    this.pending = readPending(this.storage, this.userId, this.chartId);
    this.restored = [...this.pending];
    this.view = this.buildView();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getView = (): ChartView => this.view;

  /** The confirmed state, without pending operations. */
  getConfirmed(): ChartState | null {
    return this.confirmed;
  }

  start(): void {
    if (this.unlisten !== null) return;
    this.unlisten = this.channel.listen({
      snapshot: (payload) => this.onSnapshot(payload),
      applied: (payload) => this.intake(payload),
      rejected: ({ opId, code }) => this.onRejected(opId, code),
      reconnected: () => this.resync(),
    });
    this.join();
  }

  stop(): void {
    if (this.unlisten === null) return;
    this.unlisten();
    this.unlisten = null;
    this.channel.leave(this.chartId);
  }

  /** Tries `chart:join` again after it failed. */
  retry(): void {
    this.status = "loading";
    this.update();
    this.join();
  }

  dismissMessage(): void {
    this.message = null;
    this.update();
  }

  /**
   * Validates the edit with the shared operation schema (the server uses the same one), applies
   * it optimistically, queues it, and sends it. An empty text cell becomes `null`.
   */
  edit(edit: ChartEdit): EditResult {
    const confirmed = this.confirmed;
    if (confirmed === null || this.level === null || this.level === "view") {
      return { ok: false, error: VIEW_ONLY };
    }
    const base = { opId: this.newOpId(), chartId: this.chartId };
    const draft =
      edit.kind === "setField"
        ? { ...base, baseRevision: this.revision, scope: "chart", ...edit }
        : {
            ...base,
            baseRevision: this.datasetRevision,
            scope: "dataset",
            kind: "setCell",
            target: { datasetId: confirmed.datasetId, rowId: edit.rowId, columnId: edit.columnId },
            value: edit.value,
          };
    const parsed = opSubmitPayloadSchema.safeParse(draft);
    if (!parsed.success) return { ok: false, error: "That value isn’t allowed here." };
    const op = parsed.data;
    this.pending = [...this.pending, op];
    this.persist();
    this.update();
    this.send(op);
    return { ok: true };
  }

  private send(op: OpSubmitPayload): void {
    this.channel.submit(op, (ack) => {
      if (!ack.ok) {
        this.onRejected(ack.opId ?? op.opId, ack.code);
        return;
      }
      this.removePending(op.opId);
      const committed = {
        opId: op.opId,
        scope: op.scope,
        scopeId: op.scope === "chart" ? op.chartId : op.target.datasetId,
        revision: ack.revision,
        kind: op.kind,
        target: op.target,
        value: op.value,
      } as Committed;
      this.intake(committed);
      // The ack removed it from the queue even when it was held for a snapshot.
      this.update();
    });
  }

  private join(): void {
    this.syncing = true;
    this.held = [];
    this.channel.join(this.chartId, (ack) => this.onJoinAck(ack));
  }

  private resync(): void {
    if (this.syncing) return;
    this.join();
  }

  private onJoinAck(ack: ChartJoinAck): void {
    if (!ack.ok) {
      this.syncing = false;
      // A malformed chart ID in the address is as unknown as a missing chart.
      this.status = ack.code === "not_found" || ack.code === "invalid" ? "not_found" : "failed";
      this.update();
      return;
    }
    if (this.status !== "ready") return;
    const restored = this.restored;
    this.restored = [];
    for (const op of restored) {
      if (this.pending.some((p) => p.opId === op.opId)) this.send(op);
    }
  }

  private onSnapshot(payload: unknown): void {
    const parsed = chartSnapshotPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.chartId !== this.chartId) return;
    const snapshot = parsed.data;
    if (snapshot.chart.workspaceId !== this.workspaceId) {
      this.syncing = false;
      this.status = "not_found";
      this.update();
      return;
    }
    this.confirmed = {
      workspaceId: snapshot.chart.workspaceId,
      title: snapshot.chart.title,
      type: snapshot.chart.type,
      config: snapshot.config,
      datasetId: snapshot.chart.dataset.id,
      datasetName: snapshot.chart.dataset.name,
      columns: snapshot.columns,
      rows: snapshot.rows,
    };
    this.revision = snapshot.revision;
    this.datasetRevision = snapshot.datasetRevision;
    this.level = snapshot.level;
    this.status = "ready";
    this.appliedOpIds.clear();
    this.syncing = false;
    // Operations committed after the snapshot was read; older ones are already in it.
    const held = this.held;
    this.held = [];
    for (const committed of held) this.intake(committed);
    this.update();
  }

  /** Holds a committed operation while a snapshot is awaited, or applies it. */
  private intake(committed: Committed): void {
    if (this.syncing) {
      this.held.push(committed);
      return;
    }
    this.applyCommitted(committed);
  }

  private applyCommitted(committed: Committed): void {
    const confirmed = this.confirmed;
    if (confirmed === null || this.appliedOpIds.has(committed.opId)) return;
    const isChart = committed.scope === "chart";
    const scopeId = isChart ? this.chartId : confirmed.datasetId;
    if (committed.scopeId !== scopeId) return;
    const last = isChart ? this.revision : this.datasetRevision;
    if (committed.revision <= last) return;
    if (committed.revision > last + 1) {
      this.resync();
      return;
    }
    this.confirmed = applyChange(confirmed, committed);
    if (isChart) this.revision = committed.revision;
    else this.datasetRevision = committed.revision;
    this.appliedOpIds.add(committed.opId);
    // The user's own `op:applied` can arrive before its ack.
    this.removePending(committed.opId);
    this.update();
  }

  private onRejected(opId: string | null, code: OpRejectionCode): void {
    const op = this.pending.find((p) => p.opId === opId);
    if (op === undefined) return;
    this.removePending(op.opId);
    this.message = `Couldn’t save ${this.describe(op)}: ${REJECTION_REASONS[code]}.`;
    this.update();
  }

  /** Names the edited field, such as "the title" or "Visits for March". */
  private describe(op: OpSubmitPayload): string {
    if (op.kind === "setField") return FIELD_LABELS[op.target];
    const state = this.confirmed;
    const column = state?.columns.find((c) => c.id === op.target.columnId);
    const row = state?.rows.find((r) => r.id === op.target.rowId);
    const rowLabel = row === undefined ? undefined : rowName(state?.columns ?? [], row);
    const columnName = column?.name ?? "a cell";
    return rowLabel === undefined ? columnName : `${columnName} for ${rowLabel}`;
  }

  private removePending(opId: string): void {
    if (!this.pending.some((p) => p.opId === opId)) return;
    this.pending = this.pending.filter((p) => p.opId !== opId);
    this.persist();
  }

  private persist(): void {
    if (this.storage === null) return;
    const key = pendingStorageKey(this.userId, this.chartId);
    try {
      if (this.pending.length === 0) this.storage.removeItem(key);
      else this.storage.setItem(key, JSON.stringify(this.pending));
    } catch {
      // Storage full or disabled: the queue still lives in memory.
    }
  }

  private buildView(): ChartView {
    const confirmed = this.confirmed;
    return {
      status: this.status,
      level: this.level,
      chart: confirmed === null ? null : this.pending.reduce(applyChange, confirmed),
      pendingCount: this.pending.length,
      message: this.message,
    };
  }

  private update(): void {
    this.view = this.buildView();
    for (const listener of this.listeners) listener();
  }
}

/** A row's label: its first text value, such as the month. */
export function rowName(columns: readonly DatasetColumn[], row: ChartRow): string | undefined {
  for (const column of columns) {
    const value = row.data[column.id];
    if (column.type === "string" && typeof value === "string") return value;
  }
  return undefined;
}
