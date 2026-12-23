import {
  OP_RATE_LIMIT,
  applyPipeline,
  chartReplayPayloadSchema,
  chartRestoredPayloadSchema,
  chartSnapshotPayloadSchema,
  datasetCheckedPayloadSchema,
  datasetRefreshFailedPayloadSchema,
  datasetUpdatedPayloadSchema,
  opSubmitPayloadSchema,
  pipelineSchema,
  switchChartType,
  type AccessChangedPayload,
  type ApiSourceStatus,
  type CellValue,
  type ChartJoinAck,
  type ChartJoinPayload,
  type ChartLevel,
  type ChartType,
  type DatasetColumn,
  type DatasetCheckedPayload,
  type DatasetRefreshFailedPayload,
  type OpAppliedPayload,
  type OpRejectedPayload,
  type OpRejectionCode,
  type OpSubmitAck,
  type OpSubmitPayload,
  type PipelineOutput,
  type PipelineStep,
  type ReplayedOp,
  type SetFieldPath,
} from "@livecolab/shared";
import { pendingStorageKey } from "./pendingStorage";

// The client chart store (ARCHITECTURE.md sections 4.5 and 5): confirmed state built only from
// snapshots, replays, and server-ordered operations, the user's pending operations on top of it,
// and the rendered state the editor shows. It also carries the pending queue across dropped
// connections: it rejoins with its last revisions, applies the replay or snapshot, and resends
// the queue in order with the original `opId`s.

/**
 * Most edits a user can have waiting to be saved, such as while offline (PROPOSAL,
 * ARCHITECTURE.md section 15). At the cap, editing pauses until edits are saved.
 */
export const PENDING_LIMIT = 100;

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
  /** Public API sources: cells and rows cannot be edited. */
  datasetReadOnly: boolean;
  /** The public API the dataset is fetched from and how its last refresh went, or null. */
  datasetSource: ApiSourceStatus | null;
  columns: readonly DatasetColumn[];
  /** The dataset's raw rows, when `rawRows` is "loaded"; empty otherwise. */
  rows: readonly ChartRow[];
  /**
   * Whether `rows` holds the raw rows (D43). A dataset with steps comes in a snapshot as its
   * output only: an editor then loads the raw rows ("loading", then "loaded"), and a viewer keeps
   * just the output ("none"), taking a new snapshot when the data changes.
   */
  rawRows: "loaded" | "loading" | "none";
  /** The dataset's transformation steps, shared by everyone (D43); the chart draws their output. */
  pipeline: readonly PipelineStep[];
  /**
   * The steps' output as the server computed it for the snapshot, until a cell or row change
   * here makes it stale (null: `chartData` runs the steps on `rows` instead).
   */
  output: PipelineOutput | null;
}

/** Saved steps this app version cannot read: the chart is not drawn from a guess. */
const UNREADABLE_STEPS: PipelineOutput = {
  ok: false,
  error: { stepId: "", stepIndex: 0, message: "The saved steps cannot be read. Reload the page." },
};

/**
 * What the chart draws (ARCHITECTURE.md §11.2): the rows after the dataset's steps, from the
 * snapshot while it is current, otherwise from the same shared functions the server runs; or
 * where the steps stopped. The data grid shows and edits `rows` themselves.
 */
export function chartData(chart: ChartState): PipelineOutput {
  if (chart.output !== null) return chart.output;
  if (chart.pipeline.length === 0) {
    return { ok: true, columns: [...chart.columns], rows: [...chart.rows] };
  }
  const result = applyPipeline(
    { columns: [...chart.columns], rows: [...chart.rows] },
    chart.pipeline,
  );
  if (!result.ok) return { ok: false, error: result.error };
  return {
    ok: true,
    columns: result.table.columns,
    rows: result.table.rows.map((row) => ({
      id: row.id,
      data: row.data as Record<string, CellValue>,
    })),
  };
}

export type ChartStatus = "loading" | "ready" | "not_found" | "failed";

/** What the editor renders. A new object after every change, so React sees each one. */
export interface ChartView {
  status: ChartStatus;
  /** The caller's level from the last snapshot, join, or access change; null before the first. */
  level: Exclude<ChartLevel, "none"> | null;
  /** Confirmed state plus pending operations, in order. Null before the first snapshot. */
  chart: ChartState | null;
  pendingCount: number;
  /** "reconnecting" while the connection is down; edits are queued until it returns. */
  connection: "online" | "reconnecting";
  /** The pending queue is at `PENDING_LIMIT`, so editing is paused. */
  paused: boolean;
  /** A short notice about edits that were not saved: which field and why, or how many. */
  message: string | null;
  /** The chart revision `chart` shows: what a save of a reviewed setting is based on. */
  revision: number;
  /** Shared filters are being saved. Until then `chart` shows the ones everyone has. */
  savingFilters: boolean;
  /** The same for the comparison. */
  savingComparison: boolean;
}

/** An edit as the editor asks for it; the store adds the IDs and the base revision. */
export type ChartEdit =
  | { kind: "setField"; target: SetFieldPath; value: unknown }
  | { kind: "setCell"; rowId: string; columnId: string; value: unknown }
  | { kind: "insertRow"; rowId: string; afterRowId: string | null; values: Record<string, unknown> }
  | { kind: "deleteRow"; rowId: string };

export type EditResult = { ok: true } | { ok: false; error: string };

/**
 * How an edit ended on the server. `conflict`: someone else changed the same setting first;
 * `revision` is the chart's now, to base the next try on once its settings were reviewed.
 */
export type EditOutcome =
  { ok: true } | { ok: false; conflict: boolean; message: string; revision: number };

export interface EditOptions {
  /** The revision the editor reviewed; the last confirmed one when left out. */
  reviewed?: number;
  /**
   * Called once when the server saved or refused the edit; the store then shows no notice of its
   * own. Not called when the whole queue is dropped because the user lost access.
   */
  onOutcome?: (outcome: EditOutcome) => void;
}

/**
 * Settings saved as a whole and against the version the editor reviewed. The server may refuse
 * them, so they are shown only once saved, and each has one save at a time.
 */
const isReviewed = (target: OpSubmitPayload["target"]) =>
  target === "filters.shared" || target === "comparison";

/** The socket events the store uses, so tests can drive it without a server. */
export interface ChartChannel {
  /** Whether the connection is up now. */
  connected(): boolean;
  /** Sends `chart:join`; dropped while disconnected (the store joins again on connect). */
  join(payload: ChartJoinPayload, onAck: (ack: ChartJoinAck) => void): void;
  leave(chartId: string): void;
  /** Sends `op:submit`; dropped while disconnected (the store resends after it rejoins). */
  submit(op: OpSubmitPayload, onAck: (ack: OpSubmitAck) => void): void;
  /** Subscribes to the chart events; returns the unsubscribe function. */
  listen(handlers: ChartChannelHandlers): () => void;
}

export interface ChartChannelHandlers {
  snapshot: (payload: unknown) => void;
  replay: (payload: unknown) => void;
  applied: (payload: OpAppliedPayload) => void;
  rejected: (payload: OpRejectedPayload) => void;
  accessChanged: (payload: AccessChangedPayload) => void;
  /** `dataset:updated`: data replaced by an import or refresh, or the chart switched datasets. */
  datasetUpdated: (payload: unknown) => void;
  /** `dataset:refresh_failed`: the dataset's API could not be read; its data is unchanged. */
  refreshFailed: (payload: unknown) => void;
  /** `dataset:checked`: the dataset was refreshed and its data had not changed. */
  sourceChecked: (payload: unknown) => void;
  /** `chart:restored`: an older version is the current chart now. */
  restored: (payload: unknown) => void;
  /** The connection came up, at first or after a drop; the socket is in no chart room yet. */
  connected: () => void;
  /** The connection dropped; Socket.IO keeps trying to reconnect. */
  disconnected: () => void;
  /**
   * The server is shutting down (a deploy or restart): it still acknowledges what it received,
   * then disconnects. Nothing new is sent until the next connection.
   */
  serverShutdown: () => void;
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
  /** Monotonic milliseconds, for pacing sends. Default: `performance.now`. */
  now?: () => number;
  /** Runs `task` after `ms`; returns a cancel function. Default: `setTimeout`. */
  schedule?: (task: () => void, ms: number) => () => void;
  /**
   * Loads every raw row of a dataset at a revision, for an editor whose snapshot brought only the
   * steps' output. Without it, such a chart cannot be edited cell by cell.
   */
  loadRows?: (datasetId: string, revision: number) => Promise<RawRows>;
}

/** What `loadRows` gives: the rows, or that the dataset moved past the revision, or a failure. */
export type RawRows = { ok: true; rows: ChartRow[] } | { ok: false; reason: "changed" | "failed" };

/** A committed operation, from `op:applied`, a replay, or the ack of the user's own operation. */
type Committed = Pick<OpAppliedPayload, "opId" | "scope" | "scopeId" | "revision"> & Change;

type Change =
  | { kind: "setField"; target: SetFieldPath; value: unknown }
  | {
      kind: "setCell";
      target: { datasetId: string; rowId: string; columnId: string };
      value: CellValue;
    }
  | {
      kind: "insertRow";
      target: { datasetId: string; rowId: string; afterRowId: string | null };
      value: Readonly<Record<string, CellValue>>;
    }
  | { kind: "deleteRow"; target: { datasetId: string; rowId: string }; value: null };

const FIELD_LABELS: Record<SetFieldPath, string> = {
  title: "the title",
  type: "the chart type",
  "axes.x.label": "the x-axis label",
  "axes.y.label": "the y-axis label",
  "encoding.x": "the x field",
  "encoding.y": "the y fields",
  "encoding.series": "the series field",
  "encoding.aggregate": "the aggregation",
  "encoding.value": "the value field",
  colorScheme: "the color scheme",
  "bar.stacked": "bar stacking",
  "heatmap.scale": "the heatmap scale",
  "heatmap.midpoint": "the heatmap midpoint",
  "legend.visible": "the legend",
  "filters.shared": "the shared filters",
  comparison: "the comparison",
};

const REJECTION_REASONS: Record<OpRejectionCode, string> = {
  forbidden: "you can only view this chart",
  invalid: "the value isn’t allowed",
  stale_after_restore: "the chart was restored to an earlier version",
  target_missing: "the row no longer exists",
  conflict: "another editor changed this setting first",
  rate_limited: "too many edits at once, so try again in a moment",
  unauthenticated: "your session ended",
  unavailable: "the server couldn’t save it, so try again",
};

const VIEW_ONLY = "You can only view this chart.";
const READ_ONLY_DATASET = "This dataset comes from a public source and can’t be edited.";
const PAUSED = "Editing is paused until your waiting edits are saved.";
const STILL_SAVING = "The last change to this setting is still being saved.";
const ROWS_LOADING = "The rows are still loading. Try again in a moment.";
const NOW_VIEW_ONLY = "you can now only view this chart";
const NO_ACCESS = "you no longer have access to this chart";

/** "1 edit wasn’t saved" or "3 edits weren’t saved". */
export function unsavedEdits(count: number): string {
  return count === 1 ? "1 edit wasn’t saved" : `${count} edits weren’t saved`;
}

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

/**
 * A row inserted right after `afterRowId` (null: first), as the server places it. A pending
 * insert whose anchor row was deleted meanwhile shows last until the server rejects it.
 */
function insertRow(state: ChartState, change: Extract<Change, { kind: "insertRow" }>): ChartState {
  const { rowId, afterRowId } = change.target;
  if (state.rows.some((row) => row.id === rowId)) return state;
  const data: Record<string, CellValue> = {};
  for (const column of state.columns) data[column.id] = change.value[column.id] ?? null;
  const row = { id: rowId, data };
  const anchor = afterRowId === null ? -1 : state.rows.findIndex((r) => r.id === afterRowId);
  const at = afterRowId !== null && anchor === -1 ? state.rows.length : anchor + 1;
  return { ...state, rows: [...state.rows.slice(0, at), row, ...state.rows.slice(at)] };
}

/** The snapshot's steps, parsed, and its output; unreadable steps show as an error. */
export function snapshotPipeline(
  pipeline: unknown,
  output: PipelineOutput | null,
): Pick<ChartState, "pipeline" | "output"> {
  const steps = pipelineSchema.safeParse(pipeline);
  if (!steps.success) return { pipeline: [], output: UNREADABLE_STEPS };
  return { pipeline: steps.data, output };
}

/**
 * The output after a cell or row change: recomputed from the raw rows, unless the steps could
 * not be read or the raw rows are not here (a new snapshot brings the new output then).
 */
function staleOutput(state: ChartState): PipelineOutput | null {
  return state.output === UNREADABLE_STEPS || state.rawRows !== "loaded" ? state.output : null;
}

function applyChange(state: ChartState, change: Change): ChartState {
  if (change.kind === "insertRow" || change.kind === "deleteRow") {
    if (change.target.datasetId !== state.datasetId) return state;
    if (change.kind === "insertRow")
      return { ...insertRow(state, change), output: staleOutput(state) };
    const { rowId } = change.target;
    return {
      ...state,
      rows: state.rows.filter((row) => row.id !== rowId),
      output: staleOutput(state),
    };
  }
  if (change.kind === "setCell") {
    const { datasetId, rowId, columnId } = change.target;
    if (datasetId !== state.datasetId) return state;
    return {
      ...state,
      rows: state.rows.map((row) =>
        row.id === rowId ? { ...row, data: { ...row.data, [columnId]: change.value } } : row,
      ),
      output: staleOutput(state),
    };
  }
  switch (change.target) {
    case "title":
      return { ...state, title: change.value as string };
    case "type": {
      const type = change.value as ChartType;
      return { ...state, type, config: switchChartType(state.config, type) };
    }
    default:
      return { ...state, config: withPath(state.config, change.target.split("."), change.value) };
  }
}

/** Whether `ops` are exactly the revisions after `from` up to `to`, all in scope `scopeId`. */
function continues(ops: readonly ReplayedOp[], scopeId: string, from: number, to: number): boolean {
  return (
    ops.length === to - from &&
    ops.every((op, index) => op.scopeId === scopeId && op.revision === from + 1 + index)
  );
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
 * One open chart. `start()` subscribes and joins once connected; `stop()` undoes it. React reads
 * it through `subscribe` and `getView` (`useSyncExternalStore`).
 *
 * - Confirmed state changes only from snapshots, replays, and committed operations, applied in
 *   revision order per scope (chart revision and dataset revision). A committed operation is
 *   applied once: its `opId` and revision are checked, so the user's own `op:applied` after its
 *   ack, or an already-committed operation's original ack, changes nothing.
 * - Every join after the first snapshot sends the last confirmed revisions
 *   (`sinceRevision`, `sinceDatasetRevision`). The server answers with `chart:replay` (only the
 *   missed operations) or a fresh `chart:snapshot`. A replay that does not continue exactly from
 *   those revisions is not used; the store asks for a snapshot instead. Committed operations that
 *   arrive while either is awaited are held and applied after it in revision order per scope,
 *   skipping duplicates; a revision still missing then means a full snapshot is requested and
 *   the operations are held again. The queue is resent only after the latest join's answer.
 * - A revision that is not the next one means something was missed: the store rejoins the same
 *   way.
 * - When the connection drops, the view shows "reconnecting" and edits keep being queued, up to
 *   `PENDING_LIMIT`. After each successful join, every pending operation not yet sent on the
 *   current connection is sent, in order, with its original `opId`; the server answers an
 *   already-committed one with its original ack. Sends are paced to the server's per-user rate
 *   limit (`OP_RATE_LIMIT`) so a long queue is not refused with `rate_limited`.
 * - Pending operations are mirrored to `storage` under the signed-in user's key, so a reload
 *   keeps them and another user who signs in to the tab never restores or sends them.
 * - A rejection drops the operation from the queue and re-renders from the confirmed state and
 *   the remaining pending operations. Losing edit access (a rejoin at view, `access:changed`)
 *   discards the whole queue. Either way the notice names the field and reason, or says how many
 *   edits were not saved. Signing out after a revoked session is handled by the auth provider.
 */
export class ChartStore {
  private readonly chartId: string;
  private readonly userId: string;
  private readonly workspaceId: string;
  private readonly channel: ChartChannel;
  private readonly storage: PendingStorage | null;
  private readonly newOpId: () => string;
  private readonly now: () => number;
  private readonly schedule: (task: () => void, ms: number) => () => void;
  private readonly loadRows: ChartStoreOptions["loadRows"];

  private confirmed: ChartState | null = null;
  private revision = 0;
  private datasetRevision = 0;
  private pending: OpSubmitPayload[];
  /** Who waits for a pending operation's outcome, by `opId`. */
  private readonly waiting = new Map<string, (outcome: EditOutcome) => void>();
  /** Pending operations already sent on the current connection. */
  private readonly sent = new Set<string>();
  /** Committed operations applied since the last snapshot. */
  private readonly appliedOpIds = new Set<string>();
  /** Committed operations that arrived while a snapshot or replay was awaited. */
  private held: Committed[] = [];
  /** Refresh outcomes received while syncing, applied in order after the snapshot or replay. */
  private heldOutcomes: (() => void)[] = [];
  private syncing = true;
  /** Applying the held operations after a snapshot or replay. */
  private draining = false;
  /** The server sent `server:shutdown`; cleared by the next connection. */
  private serverStopping = false;
  /** Counts `chart:join`s; only the latest one's ack is used. */
  private joinCount = 0;
  private online = false;
  /** The last `chart:join` on the current connection succeeded. */
  private joined = false;
  private status: ChartStatus = "loading";
  private level: ChartView["level"] = null;
  private message: string | null = null;
  /** Edits not saved since the notice was last dismissed. */
  private unsaved = 0;
  /** Send budget mirroring the server's token bucket. */
  private tokens: number = OP_RATE_LIMIT.burst;
  private tokensAt: number;
  private cancelFlush: (() => void) | null = null;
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
    this.now = options.now ?? (() => performance.now());
    this.schedule =
      options.schedule ??
      ((task, ms) => {
        const timer = setTimeout(task, ms);
        return () => clearTimeout(timer);
      });
    this.loadRows = options.loadRows;
    this.tokensAt = this.now();
    this.pending = readPending(this.storage, this.userId, this.chartId);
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
      replay: (payload) => this.onReplay(payload),
      applied: (payload) => this.intake(payload),
      rejected: ({ opId, code }) => this.onRejected(opId, code),
      accessChanged: (payload) => this.onAccessChanged(payload),
      datasetUpdated: (payload) => this.onDatasetUpdated(payload),
      refreshFailed: (payload) => this.onRefreshFailed(payload),
      sourceChecked: (payload) => this.onSourceChecked(payload),
      restored: (payload) => this.onRestored(payload),
      connected: () => this.onConnected(),
      disconnected: () => this.onDisconnected(),
      serverShutdown: () => this.onServerShutdown(),
    });
    this.online = this.channel.connected();
    if (this.online) this.join();
    this.update();
  }

  stop(): void {
    if (this.unlisten === null) return;
    this.unlisten();
    this.unlisten = null;
    this.cancelFlush?.();
    this.cancelFlush = null;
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
    this.unsaved = 0;
    this.update();
  }

  /**
   * Validates the edit with the shared operation schema (the server uses the same one), applies
   * it optimistically, queues it, and sends it when connected. An empty text cell becomes
   * `null`. Refused at `PENDING_LIMIT` pending edits. Shared filters and
   * the comparison are not applied optimistically, since the server may refuse them, and wait
   * for their previous save to end.
   */
  edit(edit: ChartEdit, { reviewed, onOutcome }: EditOptions = {}): EditResult {
    const confirmed = this.confirmed;
    if (confirmed === null || this.level === null || this.level === "view") {
      return { ok: false, error: VIEW_ONLY };
    }
    if (this.pending.length >= PENDING_LIMIT) return { ok: false, error: PAUSED };
    if (edit.kind !== "setField" && confirmed.datasetReadOnly) {
      return { ok: false, error: READ_ONLY_DATASET };
    }
    if (edit.kind !== "setField" && confirmed.rawRows !== "loaded") {
      return { ok: false, error: ROWS_LOADING };
    }
    if (
      edit.kind === "setField" &&
      isReviewed(edit.target) &&
      this.pending.some((op) => op.target === edit.target)
    ) {
      return { ok: false, error: STILL_SAVING };
    }
    const base = { opId: this.newOpId(), chartId: this.chartId };
    const dataset = {
      ...base,
      baseRevision: this.datasetRevision,
      scope: "dataset",
      kind: edit.kind,
    };
    const { datasetId } = confirmed;
    let draft;
    switch (edit.kind) {
      case "setField":
        draft = { ...base, baseRevision: reviewed ?? this.revision, scope: "chart", ...edit };
        break;
      case "setCell":
        draft = {
          ...dataset,
          target: { datasetId, rowId: edit.rowId, columnId: edit.columnId },
          value: edit.value,
        };
        break;
      case "insertRow":
        draft = {
          ...dataset,
          target: { datasetId, rowId: edit.rowId, afterRowId: edit.afterRowId },
          value: edit.values,
        };
        break;
      case "deleteRow":
        draft = { ...dataset, target: { datasetId, rowId: edit.rowId }, value: null };
        break;
    }
    const parsed = opSubmitPayloadSchema.safeParse(draft);
    if (!parsed.success) return { ok: false, error: "That value isn’t allowed here." };
    const op = parsed.data;
    this.pending = [...this.pending, op];
    if (onOutcome !== undefined) this.waiting.set(op.opId, onOutcome);
    this.persist();
    this.update();
    this.flush();
    return { ok: true };
  }

  /** Takes one send from the budget, or returns how many milliseconds until one is available. */
  private takeToken(): number {
    const time = this.now();
    const { burst, perSecond } = OP_RATE_LIMIT;
    this.tokens = Math.min(burst, this.tokens + ((time - this.tokensAt) / 1000) * perSecond);
    this.tokensAt = time;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - this.tokens) / perSecond) * 1000);
  }

  /** Sends, in order, the pending operations not yet sent on this connection. */
  private flush(): void {
    if (!this.online || this.serverStopping || !this.joined || this.cancelFlush !== null) return;
    for (const op of this.pending) {
      if (this.sent.has(op.opId)) continue;
      const wait = this.takeToken();
      if (wait > 0) {
        this.cancelFlush = this.schedule(() => {
          this.cancelFlush = null;
          this.flush();
        }, wait);
        return;
      }
      this.sent.add(op.opId);
      this.send(op);
    }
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
      this.settle(op.opId, { ok: true });
    });
  }

  /**
   * `chart:join`, with the last confirmed revisions once there are any (`full` leaves them out,
   * as does a store without the raw rows: a replay's cell operations need them).
   */
  private join(full = false): void {
    this.syncing = true;
    this.held = [];
    this.joined = false;
    const payload: ChartJoinPayload =
      this.confirmed === null || full || this.confirmed.rawRows !== "loaded"
        ? { chartId: this.chartId }
        : {
            chartId: this.chartId,
            sinceRevision: this.revision,
            sinceDatasetRevision: this.datasetRevision,
          };
    // A join replaced by a newer one (an unusable replay, a gap after a snapshot) is ignored, so
    // the queue is resent only after the newer join's snapshot.
    const count = ++this.joinCount;
    this.channel.join(payload, (ack) => {
      if (count === this.joinCount) this.onJoinAck(ack);
    });
  }

  private resync(): void {
    // Offline, the next connection rejoins anyway.
    if (this.syncing || !this.online || this.serverStopping) return;
    this.join();
  }

  private onConnected(): void {
    this.online = true;
    this.serverStopping = false;
    this.join();
    this.update();
  }

  /** Shows "Reconnecting…" at once and holds new edits; acks for sent ones still arrive. */
  private onServerShutdown(): void {
    this.serverStopping = true;
    this.cancelFlush?.();
    this.cancelFlush = null;
    this.update();
  }

  private onDisconnected(): void {
    this.online = false;
    this.joined = false;
    // Nothing sent on the old connection will be answered; it is all sent again after rejoining.
    this.sent.clear();
    this.held = [];
    this.cancelFlush?.();
    this.cancelFlush = null;
    this.update();
  }

  private onJoinAck(ack: ChartJoinAck): void {
    if (!ack.ok) {
      this.syncing = false;
      if (ack.code === "unauthenticated") {
        // The session ended; the auth provider discards the queue and goes to sign-in.
        return;
      }
      // A malformed chart ID in the address is as unknown as a missing chart.
      const gone = ack.code === "not_found" || ack.code === "invalid";
      this.status = gone ? "not_found" : "failed";
      if (gone) this.loseAccess();
      this.update();
      return;
    }
    if (this.status !== "ready") return;
    this.joined = true;
    if (ack.level !== "none") this.level = ack.level;
    if (this.level === "view") this.discardPending(NOW_VIEW_ONLY);
    this.flush();
    this.update();
  }

  private onSnapshot(payload: unknown): void {
    const parsed = chartSnapshotPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.chartId !== this.chartId) return;
    const snapshot = parsed.data;
    if (snapshot.chart.workspaceId !== this.workspaceId) {
      this.syncing = false;
      this.status = "not_found";
      this.loseAccess();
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
      datasetReadOnly: snapshot.chart.dataset.readOnly,
      datasetSource: snapshot.chart.dataset.source,
      columns: snapshot.columns,
      rows: snapshot.rows ?? [],
      rawRows: snapshot.rows !== null ? "loaded" : snapshot.level === "view" ? "none" : "loading",
      ...snapshotPipeline(snapshot.pipeline, snapshot.output),
    };
    this.revision = snapshot.revision;
    this.datasetRevision = snapshot.datasetRevision;
    this.level = snapshot.level;
    this.status = "ready";
    this.appliedOpIds.clear();
    if (this.confirmed.rawRows === "loading") {
      // The chart draws the output now; operations wait, held, until the raw rows are here.
      this.update();
      this.fetchRawRows(snapshot.chart.dataset.id, snapshot.datasetRevision);
      return;
    }
    this.finishSync();
  }

  /**
   * Loads the raw rows at the snapshot's dataset revision for an editor, then applies what was
   * held meanwhile. If the dataset moved on first, a new snapshot is taken; if loading fails, the
   * chart shows the failure with Retry. A newer join makes the answer moot.
   */
  private fetchRawRows(datasetId: string, revision: number): void {
    const count = this.joinCount;
    const load = this.loadRows ?? (() => Promise.resolve<RawRows>({ ok: false, reason: "failed" }));
    void load(datasetId, revision).then((result) => {
      const confirmed = this.confirmed;
      if (count !== this.joinCount || confirmed === null || confirmed.datasetId !== datasetId) {
        return;
      }
      if (result.ok) {
        this.confirmed = { ...confirmed, rows: result.rows, rawRows: "loaded" };
        this.finishSync();
      } else if (result.reason === "changed") {
        this.join(true);
      } else {
        this.syncing = false;
        this.status = "failed";
        this.update();
      }
    });
  }

  /**
   * `chart:replay`: the operations committed after the revisions this store sent, applied in
   * order. One that does not continue exactly from the confirmed revisions is not used, and a
   * full snapshot is requested instead.
   */
  private onReplay(payload: unknown): void {
    const parsed = chartReplayPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.chartId !== this.chartId) return;
    const confirmed = this.confirmed;
    if (!this.syncing || confirmed === null) return;
    const replay = parsed.data;
    const usable =
      continues(replay.chartOps, this.chartId, this.revision, replay.revision) &&
      continues(
        replay.datasetOps,
        confirmed.datasetId,
        this.datasetRevision,
        replay.datasetRevision,
      );
    if (!usable) {
      this.join(true);
      return;
    }
    this.syncing = false;
    this.confirmed = { ...confirmed, datasetSource: replay.source };
    for (const op of [...replay.chartOps, ...replay.datasetOps]) {
      this.applyCommitted(op as Committed);
    }
    // A replay may answer a rejoin after a failed join (Retry or a reconnect while failed).
    this.status = "ready";
    this.finishSync();
  }

  /**
   * Applies the operations held while syncing, in revision order per scope. Those at or below
   * the confirmed revisions, or already applied by `opId`, are skipped. If a revision is still
   * missing, a full snapshot is requested and the rest are held again.
   */
  private finishSync(): void {
    this.syncing = false;
    const held = [...this.held].sort((a, b) =>
      a.scope === b.scope ? a.revision - b.revision : a.scope === "chart" ? -1 : 1,
    );
    this.held = [];
    this.draining = true;
    for (const committed of held) this.intake(committed);
    this.draining = false;
    for (const apply of this.heldOutcomes.splice(0)) apply();
    this.update();
  }

  /**
   * The dataset's data was replaced without operations (an import), or this chart now uses
   * another dataset: rejoin, which answers with a snapshot of the new data. After a switch the
   * join is a full one, without the old dataset's revision: the snapshot brings the new dataset's
   * ID and revision, taken as they are even when that revision is lower. Pending edits are sent
   * again after it, as after any resync; those aimed at rows that are gone are refused.
   */
  private onDatasetUpdated(payload: unknown): void {
    const parsed = datasetUpdatedPayloadSchema.safeParse(payload);
    const confirmed = this.confirmed;
    if (!parsed.success || confirmed === null || !this.online || this.serverStopping) return;
    const { datasetId, datasetRevision, chartId } = parsed.data;
    if (chartId !== undefined) {
      if (chartId === this.chartId) this.join(true);
      return;
    }
    if (datasetId === confirmed.datasetId && datasetRevision > this.datasetRevision) this.join();
  }

  /**
   * `chart:restored`: rejoin for the restored chart, in full, since its settings and perhaps its
   * dataset changed without operations. Edits made before it are still sent, and the server
   * refuses them (`stale_after_restore`), so each is named in the notice.
   */
  private onRestored(payload: unknown): void {
    const parsed = chartRestoredPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.chartId !== this.chartId) return;
    if (this.confirmed !== null && this.online && !this.serverStopping) this.join(true);
  }

  /** `dataset:refresh_failed`: the data stays, and everyone sees why it is not newer. */
  private onRefreshFailed(payload: unknown): void {
    const parsed = datasetRefreshFailedPayloadSchema.safeParse(payload);
    if (parsed.success) this.applyOutcome(() => this.applyFailure(parsed.data));
  }

  /** `dataset:checked`: the same data, confirmed by the provider at a later time. */
  private onSourceChecked(payload: unknown): void {
    const parsed = datasetCheckedPayloadSchema.safeParse(payload);
    if (parsed.success) this.applyOutcome(() => this.applyChecked(parsed.data));
  }

  /**
   * Applies a refresh outcome now, or, while a snapshot or replay is awaited, after it, since
   * that may have been read first.
   */
  private applyOutcome(apply: () => void): void {
    if (this.syncing) {
      this.heldOutcomes.push(apply);
      return;
    }
    apply();
    this.update();
  }

  /** Shows the new status unless it is already known, perhaps with a later failure. */
  private applyChecked({ datasetId, source }: DatasetCheckedPayload): void {
    const known = this.confirmed?.datasetSource ?? null;
    if (this.confirmed === null || known === null || this.confirmed.datasetId !== datasetId) return;
    if (Date.parse(source.lastSuccessAt ?? "") <= Date.parse(known.lastSuccessAt ?? "")) return;
    this.confirmed = { ...this.confirmed, datasetSource: source };
  }

  /** Shows the failure unless the dataset was refreshed successfully since. */
  private applyFailure({ datasetId, error, lastSuccessAt }: DatasetRefreshFailedPayload): void {
    const source = this.confirmed?.datasetSource ?? null;
    if (this.confirmed === null || source === null) return;
    if (this.confirmed.datasetId !== datasetId || source.lastSuccessAt !== lastSuccessAt) return;
    this.confirmed = { ...this.confirmed, datasetSource: { ...source, lastError: error } };
  }

  private onAccessChanged({ chartId, level }: AccessChangedPayload): void {
    if (chartId !== this.chartId) return;
    if (level === "none") {
      this.status = "not_found";
      this.joined = false;
      this.loseAccess();
    } else {
      this.level = level;
      if (level === "view") this.discardPending(NOW_VIEW_ONLY);
      // Allowed to edit now: a new snapshot, then the raw rows, make the grid editable.
      else if (this.confirmed?.rawRows === "none") this.resync();
    }
    this.update();
  }

  /** The chart can no longer be viewed: nothing more can be edited or saved. */
  private loseAccess(): void {
    this.level = null;
    this.discardPending(NO_ACCESS);
  }

  /** Drops every pending operation with a notice that says how many were not saved. */
  private discardPending(reason: string): void {
    const count = this.pending.length;
    if (count === 0) return;
    this.pending = [];
    this.waiting.clear();
    this.sent.clear();
    this.persist();
    this.unsaved += count;
    this.message = `${unsavedEdits(this.unsaved)}: ${reason}.`;
  }

  /** Holds a committed operation while a snapshot or replay is awaited, or applies it. */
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
    if (!isChart && confirmed.rawRows !== "loaded") {
      // The output cannot be updated without the raw rows: a new snapshot brings it.
      this.resync();
      return;
    }
    if (committed.revision > last + 1) {
      if (this.draining) {
        // Still missing after the snapshot or replay: start over from a full snapshot.
        this.join(true);
        this.held.push(committed);
      } else {
        this.resync();
      }
      return;
    }
    this.confirmed = applyChange(confirmed, committed);
    if (isChart) this.revision = committed.revision;
    else this.datasetRevision = committed.revision;
    this.appliedOpIds.add(committed.opId);
    // The user's own operation can arrive before its ack, or in a replay after a lost ack.
    this.removePending(committed.opId);
    this.update();
    this.settle(committed.opId, { ok: true });
  }

  /** Tells whoever waits for the operation how it ended, once. */
  private settle(opId: string, outcome: EditOutcome): void {
    const onOutcome = this.waiting.get(opId);
    this.waiting.delete(opId);
    onOutcome?.(outcome);
  }

  private onRejected(opId: string | null, code: OpRejectionCode): void {
    const op = this.pending.find((p) => p.opId === opId);
    if (op === undefined) return;
    const what = this.describe(op);
    this.removePending(op.opId);
    // An insert's missing target is the row it was placed after.
    const reason =
      op.kind === "insertRow" && code === "target_missing"
        ? "the row it followed was deleted"
        : REJECTION_REASONS[code];
    const detail = `Couldn’t save ${what}: ${reason}.`;
    if (this.waiting.has(op.opId)) {
      this.update();
      const { revision } = this;
      this.settle(op.opId, { ok: false, conflict: code === "conflict", message: detail, revision });
      return;
    }
    this.unsaved += 1;
    this.message = this.unsaved === 1 ? detail : `${unsavedEdits(this.unsaved)}. Latest: ${detail}`;
    this.update();
  }

  /** Names the edited field, such as "the title" or "Visits for March". */
  private describe(op: OpSubmitPayload): string {
    if (op.kind === "setField") return FIELD_LABELS[op.target];
    if (op.kind === "insertRow") return "the new row";
    const state = this.confirmed;
    const row = state?.rows.find((r) => r.id === op.target.rowId);
    const rowLabel = row === undefined ? undefined : rowName(state?.columns ?? [], row);
    if (op.kind === "deleteRow") {
      return rowLabel === undefined ? "a row deletion" : `the deletion of ${rowLabel}`;
    }
    const { columnId } = op.target;
    const columnName = state?.columns.find((c) => c.id === columnId)?.name ?? "a cell";
    return rowLabel === undefined ? columnName : `${columnName} for ${rowLabel}`;
  }

  private removePending(opId: string): void {
    if (!this.pending.some((p) => p.opId === opId)) return;
    this.pending = this.pending.filter((p) => p.opId !== opId);
    this.sent.delete(opId);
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
      chart:
        confirmed === null
          ? null
          : this.pending.filter((op) => !isReviewed(op.target)).reduce(applyChange, confirmed),
      pendingCount: this.pending.length,
      connection: this.online && !this.serverStopping ? "online" : "reconnecting",
      paused: this.pending.length >= PENDING_LIMIT,
      message: this.message,
      revision: this.revision,
      savingFilters: this.pending.some((op) => op.target === "filters.shared"),
      savingComparison: this.pending.some((op) => op.target === "comparison"),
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
