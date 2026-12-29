import { performance } from "node:perf_hooks";
import {
  MAX_DATASET_ROWS,
  OP_MAX_PAYLOAD_BYTES,
  castImportCell,
  isValidChartConfig,
  opSubmitPayloadSchema,
  switchChartType,
  type AnnotationSummary,
  type CellValue,
  type ChartType,
  type OpAppliedPayload,
  type OpRejectionCode,
  type OpSubmitAck,
  type OpSubmitPayload,
} from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { ActiveSession } from "../auth/session.js";
import { loadChartStanding } from "../charts/access.js";
import { comparisonRooms, sendComparisonUpdated } from "../charts/comparison.js";
import { SOCKET_EVENT_ACCESS } from "../socket/events.js";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { authorize, judge } from "../permissions/guard.js";
import { chartRoom, replier } from "../socket/chart-room.js";
import type { RealtimeServer, RealtimeSocket } from "../socket/server.js";
import type { InFlight } from "./in-flight.js";
import type { DeliverySlot, OrderedDelivery } from "./ordered-delivery.js";
import { orphanAnnotations, sendAnnotationsUpdated } from "../annotations/model.js";
import { positionBetween } from "./positions.js";
import type { UserLimit } from "./shared-limits.js";
import type { Checkpoints } from "../versions/checkpoints.js";
import { viewersChanged } from "../share/live.js";
import { leftByRestore, markChanged, type ChangedChart } from "../versions/model.js";

/** How long an operation may wait for a pooled connection, and how long its transaction may run. */
export interface OpTransactionLimits {
  maxWait: number;
  timeout: number;
}

/** 10 s to obtain a connection, then 10 s for the transaction (owner-approved, PRD D22). */
export const OP_TRANSACTION_LIMITS: OpTransactionLimits = { maxWait: 10_000, timeout: 10_000 };

export interface OpPipelineDeps {
  db: Db;
  io: RealtimeServer;
  log: FastifyBaseLogger;
  /** Shared by every socket, so each scope's operations go out in revision order. */
  delivery: OrderedDelivery;
  /** Told how many changes each chart has gathered since its last version. */
  checkpoints: Checkpoints;
  /** Shared by every socket, so each user has one operation budget on this instance. */
  allowUser: UserLimit;
  transactionLimits: OpTransactionLimits;
  currentSession: (socket: RealtimeSocket) => Promise<ActiveSession | null>;
  endSession: (socket: RealtimeSocket) => void;
  /** Shared by every socket: operations from receipt until their ack, for a graceful shutdown. */
  inFlight: InFlight;
}

type ChartOp = Extract<OpSubmitPayload, { scope: "chart" }>;
type DatasetOp = Extract<OpSubmitPayload, { scope: "dataset" }>;

/** Rolls the transaction back and rejects the operation with `code`. */
class OpRejected extends Error {
  constructor(readonly code: OpRejectionCode) {
    super(code);
  }
}

/**
 * One token bucket per user ID: `burst` operations at once, refilled at `perSecond`. Returns
 * whether one more operation by that user may go ahead. Every socket and session of a user
 * draws from the same bucket on this instance; with more than one instance the limit is in Redis
 * (`shared-limits.ts`) and this one stands in while Redis is away. Uses the server's monotonic clock only. Buckets that have
 * refilled are dropped about once a minute, since a full bucket and a new one behave the same.
 */
export function userTokenBuckets(
  { burst, perSecond }: { burst: number; perSecond: number },
  now: () => number = () => performance.now(),
): (userId: string) => boolean {
  const buckets = new Map<string, { tokens: number; last: number }>();
  const msToFill = (burst / perSecond) * 1000;
  let lastSweep = now();
  return (userId) => {
    const time = now();
    if (time - lastSweep >= 60_000) {
      for (const [id, bucket] of buckets) {
        if (time - bucket.last >= msToFill) buckets.delete(id);
      }
      lastSweep = time;
    }
    const bucket = buckets.get(userId) ?? { tokens: burst, last: time };
    bucket.tokens = Math.min(burst, bucket.tokens + ((time - bucket.last) / 1000) * perSecond);
    bucket.last = time;
    buckets.set(userId, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };
}

const opIdSchema = z.uuid();

/** The payload's `opId` if it has a valid one, so even a rejection can name the operation. */
function claimedOpId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  return opIdSchema.safeParse((payload as { opId?: unknown }).opId).data ?? null;
}

/** The operation, if the payload is within the size cap and matches the schema. */
function parseOp(payload: unknown): OpSubmitPayload | null {
  const json = JSON.stringify(payload) as string | undefined;
  if (json === undefined || Buffer.byteLength(json, "utf8") > OP_MAX_PAYLOAD_BYTES) return null;
  const parsed = opSubmitPayloadSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

/**
 * The stored workspace of the chart, if the user may edit it through this socket: the socket
 * joined the chart and still holds it (live revocation removes it), `can(chart.edit)` passes
 * against stored records, and a dataset operation names the chart's own dataset in the same
 * workspace. This turns most refusals away before any lock is taken; `assertStillEditable`
 * repeats the permission check inside the transaction, and that check is the one that counts.
 */
async function editableChart(
  db: Db,
  socket: RealtimeSocket,
  op: OpSubmitPayload,
  userId: string,
): Promise<string | null> {
  if (!Object.hasOwn(socket.data.charts, op.chartId)) return null;
  const standing = await loadChartStanding(db, op.chartId, userId);
  if (standing === null) return null;
  const { resource, role } = standing;
  if (!judge(userId, role, SOCKET_EVENT_ACCESS["op:submit"], resource).ok) return null;
  // A chart's dataset is always in its workspace (a composite foreign key).
  if (op.scope === "dataset" && op.target.datasetId !== standing.datasetId) {
    if (await leftByRestore(db, op.chartId, op.target.datasetId)) {
      throw new OpRejected("stale_after_restore");
    }
    return null;
  }
  return resource.workspaceId;
}

/**
 * Inside the transaction, after the scope's revision lock: `can(chart.edit)` against the stored
 * chart and membership as they are now, never the level the socket cached at `chart:join`. The
 * chart and membership rows are share-locked until commit, so a role change, removal, or
 * restriction either commits before this check (and the edit is refused) or waits until the
 * edit has committed.
 */
async function assertStillEditable(
  tx: Prisma.TransactionClient,
  chartId: string,
  userId: string,
  workspaceId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT 1 FROM charts AS c
    JOIN memberships AS m ON m.workspace_id = c.workspace_id AND m.user_id = ${userId}::uuid
    WHERE c.id = ${chartId}::uuid
    FOR SHARE`;
  // A statement of its own, so it sees everything committed before the locks were granted.
  const standing = await loadChartStanding(tx, chartId, userId);
  if (standing?.resource.workspaceId !== workspaceId) throw new OpRejected("forbidden");
  const { resource, role } = standing;
  if (!judge(userId, role, SOCKET_EVENT_ACCESS["op:submit"], resource).ok) {
    throw new OpRejected("forbidden");
  }
}

/** `config` with `value` at `path`, creating objects along the way. */
function withPath(
  config: unknown,
  path: readonly string[],
  value: unknown,
): Prisma.InputJsonObject {
  const copy: Record<string, unknown> =
    typeof config === "object" && config !== null && !Array.isArray(config) ? { ...config } : {};
  const [key, ...rest] = path;
  if (key !== undefined) copy[key] = rest.length === 0 ? value : withPath(copy[key], rest, value);
  return copy as Prisma.InputJsonObject;
}

/**
 * Applies a chart setting under the chart's revision lock; returns the new revision. A config
 * change must leave a config that is valid for the chart's type (PRD decision D27), otherwise
 * nothing is applied (`invalid`). A type switch also keeps or clears settings as
 * `switchChartType` says. Shared filters and the comparison are each saved as a whole, so a save
 * based on a revision before their last change is refused with `conflict` instead of dropping
 * that change. A comparison may only name a dataset of the chart's workspace that the author can
 * read (`invalid`). An edit based on a revision before the chart's last restore is refused with
 * `stale_after_restore`, so it never lands on settings its author did not see.
 */
async function applyChartOp(
  tx: Prisma.TransactionClient,
  op: ChartOp,
  userId: string,
  workspaceId: string,
  afterLock: () => Promise<void>,
): Promise<{ revision: number; changed: ChangedChart[] }> {
  // The row lock serializes every operation on this chart until commit.
  const [locked] = await tx.$queryRaw<
    {
      revision: number;
      type: ChartType;
      config: Prisma.JsonValue;
      filters_revision: number;
      comparison_revision: number;
      restore_revision: number | null;
    }[]
  >`
    UPDATE charts SET revision = revision + 1, updated_at = now()
    WHERE id = ${op.chartId}::uuid AND workspace_id = ${workspaceId}::uuid
    RETURNING revision, type::text AS type, config, shared_filters_revision AS filters_revision,
      comparison_revision, last_restore_revision AS restore_revision`;
  // Deleted since the permission check.
  if (locked === undefined) throw new OpRejected("forbidden");
  await afterLock();
  if (op.baseRevision < (locked.restore_revision ?? 0)) throw new OpRejected("stale_after_restore");
  const changesFilters = op.target === "filters.shared";
  if (
    (changesFilters && op.baseRevision < locked.filters_revision) ||
    (op.target === "comparison" && op.baseRevision < locked.comparison_revision)
  ) {
    throw new OpRejected("conflict");
  }
  if (op.target === "comparison" && op.value !== null) {
    await assertComparable(tx, op.value.datasetId, userId, workspaceId);
  }
  const changed = await markChanged(tx, { chartId: op.chartId }, userId);
  const where = { id: op.chartId };
  if (op.target === "title") {
    await tx.chart.update({ where, data: { title: op.value } });
    return { revision: locked.revision, changed };
  }
  const stored = isJsonObject(locked.config) ? locked.config : {};
  const type = op.target === "type" ? op.value : locked.type;
  const config =
    op.target === "type"
      ? switchChartType(stored, op.value)
      : withPath(stored, op.target.split("."), op.value);
  if (!isValidChartConfig(type, config)) throw new OpRejected("invalid");
  await tx.chart.update({
    where,
    data: {
      type,
      config: config as Prisma.InputJsonObject,
      ...(changesFilters ? { sharedFiltersRevision: locked.revision } : {}),
      // A type switch can change the comparison too.
      ...(config.comparison === stored.comparison ? {} : { comparisonRevision: locked.revision }),
    },
  });
  return { revision: locked.revision, changed };
}

/**
 * Refuses a comparison dataset that is not in the chart's workspace or that the author cannot
 * read. The shared lock waits for a change to the dataset that is being saved, and the next one
 * waits for this comparison, so the chart is told about every change after the one it loads.
 */
async function assertComparable(
  tx: Prisma.TransactionClient,
  datasetId: string,
  userId: string,
  workspaceId: string,
): Promise<void> {
  const found = await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM datasets
    WHERE id = ${datasetId}::uuid AND workspace_id = ${workspaceId}::uuid
    FOR SHARE`;
  const resource = { kind: "dataset", workspaceId, datasetId } as const;
  if (found.length === 0 || !(await authorize(tx, userId, "dataset.read", resource)).ok) {
    throw new OpRejected("invalid");
  }
}

function isJsonObject(value: Prisma.JsonValue): value is Prisma.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const storedColumnsSchema = z.array(z.looseObject({ id: z.string(), type: z.string() }));
type StoredColumn = z.infer<typeof storedColumnsSchema>[number];

/**
 * Whether `value` may be stored in a column of `type`: numbers in `number` columns, booleans in
 * `boolean` columns, real calendar dates as `YYYY-MM-DD` in `date` columns, text in `string`
 * columns, and empty (null) anywhere.
 */
export function fitsColumn(type: string, value: CellValue): boolean {
  if (value === null) return true;
  switch (type) {
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "date":
      return typeof value === "string" && castImportCell(value, { type: "date" }) === value;
    case "string":
      return typeof value === "string";
    default:
      return false;
  }
}

/**
 * Sets one cell; `target_missing` when the row is gone. Annotations on the value the cell had,
 * if no other row has it, are orphaned.
 */
async function setCell(
  tx: Prisma.TransactionClient,
  op: Extract<DatasetOp, { kind: "setCell" }>,
  columns: StoredColumn[],
): Promise<AnnotationSummary[]> {
  const { datasetId, rowId, columnId } = op.target;
  const column = columns.find((c) => c.id === columnId);
  if (column === undefined || !fitsColumn(column.type, op.value)) throw new OpRejected("invalid");
  const [updated] = await tx.$queryRaw<{ previous: Prisma.JsonValue }[]>`
    UPDATE dataset_rows AS r
    SET data = jsonb_set(r.data, ARRAY[${columnId}::text], ${JSON.stringify(op.value)}::jsonb)
    FROM dataset_rows AS old
    WHERE r.dataset_id = ${datasetId}::uuid AND r.row_id = ${rowId}::uuid
      AND old.dataset_id = r.dataset_id AND old.row_id = r.row_id
    RETURNING old.data -> ${columnId}::text AS previous`;
  if (updated === undefined) throw new OpRejected("target_missing");
  return orphanAnnotations(tx, { kind: "cell", datasetId, columnId, previous: updated.previous });
}

/**
 * Inserts a row with the client's `rowId` right after `afterRowId` (null: first), with every
 * column present (values left out are empty). The row ID must be unused (`invalid`), and the
 * dataset below `MAX_DATASET_ROWS` (`invalid`). When `afterRowId` no longer exists the insert is
 * rejected with `target_missing` rather than placed after a surviving neighbor (ARCHITECTURE.md
 * section 4.4 default, PRD D31): the user sees why and can insert again where they want it.
 */
async function insertRow(
  tx: Prisma.TransactionClient,
  op: Extract<DatasetOp, { kind: "insertRow" }>,
  columns: StoredColumn[],
  rowCount: number,
): Promise<void> {
  const { datasetId, rowId, afterRowId } = op.target;
  const data: Record<string, CellValue> = {};
  for (const column of columns) data[column.id] = null;
  for (const [columnId, value] of Object.entries(op.value)) {
    const column = columns.find((c) => c.id === columnId);
    if (column === undefined || !fitsColumn(column.type, value)) throw new OpRejected("invalid");
    data[columnId] = value;
  }
  const where = { datasetId };
  if (rowCount >= MAX_DATASET_ROWS) throw new OpRejected("invalid");
  const order = [{ position: "asc" as const }, { rowId: "asc" as const }];
  let before = "";
  let after: string | null;
  if (afterRowId === null) {
    const first = await tx.datasetRow.findFirst({
      where,
      orderBy: order,
      select: { position: true },
    });
    after = first?.position ?? null;
  } else {
    const anchor = await tx.datasetRow.findUnique({
      where: { datasetId_rowId: { datasetId, rowId: afterRowId } },
      select: { position: true, rowId: true },
    });
    if (anchor === null) throw new OpRejected("target_missing");
    before = anchor.position;
    // The next row in (position, row_id) order.
    const next = await tx.datasetRow.findFirst({
      where: {
        datasetId,
        OR: [
          { position: { gt: anchor.position } },
          { position: anchor.position, rowId: { gt: anchor.rowId } },
        ],
      },
      orderBy: order,
      select: { position: true },
    });
    after = next?.position ?? null;
  }
  // Rows sharing a position (never created here) have no key between them; place after both.
  if (after !== null && after <= before) after = null;
  const inserted = await tx.datasetRow.createMany({
    data: [{ datasetId, rowId, position: positionBetween(before, after), data }],
    skipDuplicates: true,
  });
  if (inserted.count === 0) throw new OpRejected("invalid");
  await tx.$executeRaw`UPDATE datasets SET row_count = row_count + 1 WHERE id = ${datasetId}::uuid`;
}

/**
 * Deletes one row; `target_missing` when it is already gone. Annotations on the row, or on a
 * category no row has any more, are orphaned in the same transaction (AC-EXP-05-4).
 */
async function deleteRow(
  tx: Prisma.TransactionClient,
  op: Extract<DatasetOp, { kind: "deleteRow" }>,
): Promise<AnnotationSummary[]> {
  const { datasetId, rowId } = op.target;
  const deleted = await tx.$queryRaw<{ data: Prisma.JsonValue }[]>`
    DELETE FROM dataset_rows WHERE dataset_id = ${datasetId}::uuid AND row_id = ${rowId}::uuid
    RETURNING data`;
  if (deleted.length === 0) throw new OpRejected("target_missing");
  await tx.$executeRaw`UPDATE datasets SET row_count = row_count - 1 WHERE id = ${datasetId}::uuid`;
  const rows = deleted.map(({ data }) => ({ rowId, data }));
  return orphanAnnotations(tx, { kind: "rows", datasetId, rows });
}

/**
 * Applies a cell or row operation under the dataset's revision lock; returns the new revision
 * and the rooms of every chart bound to the dataset, so viewers of each of those charts get it,
 * and of every chart comparing with it.
 * The lock statement also re-checks that the chart still uses the dataset. Read-only datasets
 * (public API sources) refuse every operation with `invalid`.
 */
async function applyDatasetOp(
  tx: Prisma.TransactionClient,
  op: DatasetOp,
  userId: string,
  workspaceId: string,
  afterLock: () => Promise<void>,
): Promise<{
  revision: number;
  changed: ChangedChart[];
  rooms: string[];
  comparing: string[];
  orphaned: AnnotationSummary[];
}> {
  const { datasetId } = op.target;
  const [locked] = await tx.$queryRaw<
    {
      revision: number;
      columns: Prisma.JsonValue;
      read_only: boolean;
      row_count: number;
      restore_revision: number | null;
    }[]
  >`
    UPDATE datasets AS d SET revision = d.revision + 1, updated_at = now()
    FROM charts AS c
    WHERE d.id = ${datasetId}::uuid AND d.workspace_id = ${workspaceId}::uuid
      AND c.id = ${op.chartId}::uuid AND c.dataset_id = d.id AND c.workspace_id = d.workspace_id
    RETURNING d.revision, d.columns, d.read_only, d.row_count,
      d.last_restore_revision AS restore_revision`;
  if (locked === undefined) {
    throw new OpRejected(
      (await leftByRestore(tx, op.chartId, datasetId)) ? "stale_after_restore" : "forbidden",
    );
  }
  await afterLock();
  if (op.baseRevision < (locked.restore_revision ?? 0)) throw new OpRejected("stale_after_restore");
  if (locked.read_only) throw new OpRejected("invalid");
  const columns = storedColumnsSchema.parse(locked.columns);
  // Every chart on the dataset shows the change (PRD D58).
  const changed = await markChanged(tx, { datasetId }, userId);
  let orphaned: AnnotationSummary[] = [];
  if (op.kind === "setCell") orphaned = await setCell(tx, op, columns);
  else if (op.kind === "insertRow") await insertRow(tx, op, columns, locked.row_count);
  else orphaned = await deleteRow(tx, op);
  return {
    revision: locked.revision,
    changed,
    rooms: changed.map((chart) => chartRoom(chart.id)),
    comparing: await comparisonRooms(tx, datasetId),
    orphaned,
  };
}

type Committed =
  | { duplicate: true; revision: number }
  | {
      duplicate: false;
      revision: number;
      /** Charts the change shows on, with their changes since their last version. */
      changed: ChangedChart[];
      rooms: string[];
      /** Charts comparing with the changed dataset. */
      comparing: string[];
      /** Annotations the change orphaned. */
      orphaned: AnnotationSummary[];
      slot: DeliverySlot;
    };

/**
 * One transaction (ARCHITECTURE.md section 4.3, step 5): record the operation by `opId`, take
 * the scope's revision row lock and the next revision, apply the change to the head state, and
 * store the revision on the operation. A known `opId` from the same author returns its original
 * revision without applying anything; from another author it is `invalid`. Right after the lock,
 * `chart.edit` is checked again against stored records.
 *
 * The transaction waits at most `limits.maxWait` for a pooled connection and runs at most
 * `limits.timeout`. Past either limit it is rolled back with nothing committed, and the caller
 * rejects the operation with `unavailable`.
 */
async function commitOperation(
  db: Db,
  delivery: OrderedDelivery,
  limits: OpTransactionLimits,
  op: OpSubmitPayload,
  userId: string,
  workspaceId: string,
): Promise<Committed> {
  const scopeId = op.scope === "chart" ? op.chartId : op.target.datasetId;
  const scopeKey = `${op.scope}:${scopeId}`;
  const held: { slot?: DeliverySlot; ended?: boolean } = {};
  try {
    return await db.$transaction(async (tx): Promise<Committed> => {
      const afterLock = async () => {
        // A transaction that already ended (timed out) must not take a place in the delivery
        // order, since nothing would release it.
        if (held.ended === true) throw new OpRejected("unavailable");
        held.slot = delivery.reserve(scopeKey);
        await assertStillEditable(tx, op.chartId, userId, workspaceId);
      };
      // A concurrent insert of the same opId waits here until the other transaction ends.
      const inserted = await tx.operation.createMany({
        data: {
          opId: op.opId,
          workspaceId,
          scope: op.scope,
          scopeId,
          chartId: op.chartId,
          authorId: userId,
          kind: op.kind,
          target: op.target,
          value: op.value ?? Prisma.JsonNull,
        },
        skipDuplicates: true,
      });
      if (inserted.count === 0) {
        const original = await tx.operation.findUnique({
          where: { opId: op.opId },
          select: { authorId: true, revision: true },
        });
        if (original?.authorId !== userId || original.revision === null) {
          throw new OpRejected("invalid");
        }
        return { duplicate: true, revision: original.revision };
      }
      const { revision, changed, rooms, comparing, orphaned } =
        op.scope === "chart"
          ? {
              ...(await applyChartOp(tx, op, userId, workspaceId, afterLock)),
              rooms: [chartRoom(op.chartId)],
              comparing: [],
              orphaned: [],
            }
          : await applyDatasetOp(tx, op, userId, workspaceId, afterLock);
      await tx.operation.update({ where: { opId: op.opId }, data: { revision } });
      // Reserved by the lock statement, which every path to here ran.
      const slot = held.slot as DeliverySlot;
      return { duplicate: false, revision, changed, rooms, comparing, orphaned, slot };
    }, limits);
  } catch (err) {
    // Rolled back: release the place in the delivery order without sending anything.
    held.ended = true;
    const { slot } = held;
    if (slot !== undefined) {
      if (err instanceof OpRejected && err.code === "conflict") {
        // The refusal follows the change that caused it, so the editor already has the latest.
        await new Promise<void>((turn) => delivery.settle(scopeKey, slot, turn));
      } else {
        delivery.settle(scopeKey, slot, null);
      }
    }
    throw err;
  }
}

/**
 * `op:submit` (ARCHITECTURE.md sections 4.3 and 10), in this order: the session must still be
 * active; the user's token bucket (shared by all their sockets) must allow it; the payload must
 * be within 16 KB and match the schema; the user must hold `chart.edit` on the stored chart
 * through a joined chart; then one transaction re-checks `chart.edit` under the lock and applies
 * it. A transaction that fails or runs out of time commits nothing and is rejected with
 * `unavailable`. Only after commit does the sender get the ack and the chart's
 * room (or every room of a chart bound to the dataset) get `op:applied`, in revision order. A
 * rejection reaches the sender as the ack and as `op:rejected`, and nothing is broadcast.
 * Client timestamps are never read; the server's revision is the only order.
 */
export function registerOpHandlers(socket: RealtimeSocket, deps: OpPipelineDeps): void {
  const {
    db,
    io,
    log,
    delivery,
    checkpoints,
    allowUser,
    transactionLimits,
    currentSession,
    endSession,
    inFlight,
  } = deps;

  socket.on("op:submit", (payload, ack) => {
    const reply = replier<OpSubmitAck>(ack);
    const opId = claimedOpId(payload);
    const reject = (code: OpRejectionCode) => {
      reply({ ok: false, opId, code });
      socket.emit("op:rejected", { opId, code });
    };

    const submit = async (): Promise<void> => {
      const session = await currentSession(socket);
      if (session === null) {
        reject("unauthenticated");
        endSession(socket);
        return;
      }
      if (!(await allowUser(session.user.id))) {
        reject("rate_limited");
        return;
      }
      const op = parseOp(payload);
      if (op === null) {
        reject("invalid");
        return;
      }
      const userId = session.user.id;
      const workspaceId = await editableChart(db, socket, op, userId);
      if (workspaceId === null) {
        reject("forbidden");
        return;
      }
      await checkpoints.ensureStarted(
        op.scope === "chart" ? { chartId: op.chartId } : { datasetId: op.target.datasetId },
      );
      const committed = await commitOperation(
        db,
        delivery,
        transactionLimits,
        op,
        userId,
        workspaceId,
      );
      const { revision } = committed;
      if (committed.duplicate) {
        // Already applied and broadcast when it first committed.
        reply({ ok: true, opId: op.opId, revision });
        return;
      }
      checkpoints.changed(committed.changed);
      const applied = {
        opId: op.opId,
        scope: op.scope,
        scopeId: op.scope === "chart" ? op.chartId : op.target.datasetId,
        kind: op.kind,
        target: op.target,
        value: op.value,
        revision,
        authorId: userId,
      } as OpAppliedPayload;
      // Resolves once the ack is sent, which may wait for earlier revisions to go out first.
      await new Promise<void>((acked) => {
        delivery.settle(`${op.scope}:${applied.scopeId}`, committed.slot, () => {
          reply({ ok: true, opId: op.opId, revision });
          io.to(committed.rooms).emit("op:applied", applied);
          viewersChanged(io, committed.rooms);
          sendComparisonUpdated(io, committed.comparing, {
            datasetId: applied.scopeId,
            datasetRevision: revision,
          });
          // After the operation, so the marker is already gone when its thread says so.
          sendAnnotationsUpdated(io, committed.orphaned);
          acked();
        });
      });
    };

    const handled = submit().catch((err: unknown) => {
      if (err instanceof OpRejected) {
        reject(err.code);
        return;
      }
      // P2028: no connection within `maxWait`, or the transaction ran past `timeout`. Either way
      // it was rolled back and nothing was committed.
      const timedOut = err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2028";
      if (timedOut) log.warn({ opId }, "op:submit transaction timed out");
      else log.error({ err, opId }, "op:submit failed");
      reject("unavailable");
    });
    // A shutdown waits for it, so an operation received before the shutdown is committed and acked.
    inFlight.track(handled);
  });
}
