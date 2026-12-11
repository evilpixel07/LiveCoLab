import { performance } from "node:perf_hooks";
import {
  OP_MAX_PAYLOAD_BYTES,
  OP_RATE_LIMIT,
  opSubmitPayloadSchema,
  type CellValue,
  type OpAppliedPayload,
  type OpRejectionCode,
  type OpSubmitAck,
  type OpSubmitPayload,
} from "@livecolab/shared";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { ActiveSession } from "../auth/session.js";
import { loadChartResource } from "../charts/access.js";
import type { Db } from "../db.js";
import { Prisma } from "../generated/prisma/client.js";
import { authorize } from "../permissions/guard.js";
import { chartRoom, replier } from "../socket/chart-room.js";
import type { RealtimeServer, RealtimeSocket } from "../socket/server.js";
import type { DeliverySlot, OrderedDelivery } from "./ordered-delivery.js";

export interface OpPipelineDeps {
  db: Db;
  io: RealtimeServer;
  log: FastifyBaseLogger;
  /** Shared by every socket, so each scope's operations go out in revision order. */
  delivery: OrderedDelivery;
  currentSession: (socket: RealtimeSocket) => Promise<ActiveSession | null>;
  endSession: (socket: RealtimeSocket) => void;
}

type ChartOp = Extract<OpSubmitPayload, { scope: "chart" }>;
type CellOp = Extract<OpSubmitPayload, { kind: "setCell" }>;

/** Rolls the transaction back and rejects the operation with `code`. */
class OpRejected extends Error {
  constructor(readonly code: OpRejectionCode) {
    super(code);
  }
}

/**
 * A token bucket: `burst` operations at once, refilled at `perSecond`. Returns whether one more
 * operation may go ahead. Uses the server's monotonic clock only.
 */
export function tokenBucket(
  { burst, perSecond }: { burst: number; perSecond: number },
  now: () => number = () => performance.now(),
): () => boolean {
  let tokens = burst;
  let last = now();
  return () => {
    const time = now();
    tokens = Math.min(burst, tokens + ((time - last) / 1000) * perSecond);
    last = time;
    if (tokens < 1) return false;
    tokens -= 1;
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
 * workspace.
 */
async function editableChart(
  db: Db,
  socket: RealtimeSocket,
  op: OpSubmitPayload,
  userId: string,
): Promise<string | null> {
  if (!Object.hasOwn(socket.data.charts, op.chartId)) return null;
  const resource = await loadChartResource(db, op.chartId, userId);
  if (resource === null) return null;
  const access = await authorize(db, userId, "chart.edit", resource);
  if (!access.ok) return null;
  if (op.scope === "dataset") {
    const bound = await db.chart.count({
      where: {
        id: op.chartId,
        datasetId: op.target.datasetId,
        dataset: { workspaceId: resource.workspaceId },
      },
    });
    if (bound === 0) return null;
  }
  return resource.workspaceId;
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

/** Applies a chart setting under the chart's revision lock; returns the new revision. */
async function applyChartOp(
  tx: Prisma.TransactionClient,
  op: ChartOp,
  workspaceId: string,
  onLocked: () => void,
): Promise<number> {
  // The row lock serializes every operation on this chart until commit.
  const [locked] = await tx.$queryRaw<{ revision: number; config: Prisma.JsonValue }[]>`
    UPDATE charts SET revision = revision + 1, updated_at = now()
    WHERE id = ${op.chartId}::uuid AND workspace_id = ${workspaceId}::uuid
    RETURNING revision, config`;
  // Deleted since the permission check.
  if (locked === undefined) throw new OpRejected("forbidden");
  onLocked();
  const where = { id: op.chartId };
  switch (op.target) {
    case "title":
      await tx.chart.update({ where, data: { title: op.value } });
      break;
    case "type":
      await tx.chart.update({ where, data: { type: op.value } });
      break;
    default:
      await tx.chart.update({
        where,
        data: { config: withPath(locked.config, op.target.split("."), op.value) },
      });
  }
  return locked.revision;
}

const storedColumnsSchema = z.array(z.looseObject({ id: z.string(), type: z.string() }));

function fitsColumn(type: string, value: CellValue): boolean {
  if (value === null) return true;
  if (type === "number") return typeof value === "number";
  if (type === "string") return typeof value === "string";
  return false;
}

/**
 * Sets a cell under the dataset's revision lock; returns the new revision and the rooms of every
 * chart bound to the dataset. The lock statement also re-checks that the chart still uses the
 * dataset.
 */
async function applyCellOp(
  tx: Prisma.TransactionClient,
  op: CellOp,
  workspaceId: string,
  onLocked: () => void,
): Promise<{ revision: number; rooms: string[] }> {
  const { datasetId, rowId, columnId } = op.target;
  const [locked] = await tx.$queryRaw<{ revision: number; columns: Prisma.JsonValue }[]>`
    UPDATE datasets AS d SET revision = d.revision + 1, updated_at = now()
    FROM charts AS c
    WHERE d.id = ${datasetId}::uuid AND d.workspace_id = ${workspaceId}::uuid
      AND c.id = ${op.chartId}::uuid AND c.dataset_id = d.id AND c.workspace_id = d.workspace_id
    RETURNING d.revision, d.columns`;
  if (locked === undefined) throw new OpRejected("forbidden");
  onLocked();
  const column = storedColumnsSchema.parse(locked.columns).find((c) => c.id === columnId);
  if (column === undefined || !fitsColumn(column.type, op.value)) throw new OpRejected("invalid");
  const updated = await tx.$executeRaw`
    UPDATE dataset_rows
    SET data = jsonb_set(data, ARRAY[${columnId}::text], ${JSON.stringify(op.value)}::jsonb)
    WHERE dataset_id = ${datasetId}::uuid AND row_id = ${rowId}::uuid`;
  if (updated === 0) throw new OpRejected("target_missing");
  const charts = await tx.chart.findMany({ where: { datasetId }, select: { id: true } });
  return { revision: locked.revision, rooms: charts.map((chart) => chartRoom(chart.id)) };
}

/** Interactive transactions wait for a pooled connection while other operations hold them. */
const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 10_000 };

type Committed =
  | { duplicate: true; revision: number }
  | { duplicate: false; revision: number; rooms: string[]; slot: DeliverySlot };

/**
 * One transaction (ARCHITECTURE.md section 4.3, step 5): record the operation by `opId`, take
 * the scope's revision row lock and the next revision, apply the change to the head state, and
 * store the revision on the operation. A known `opId` from the same author returns its original
 * revision without applying anything; from another author it is `invalid`.
 */
async function commitOperation(
  db: Db,
  delivery: OrderedDelivery,
  op: OpSubmitPayload,
  userId: string,
  workspaceId: string,
): Promise<Committed> {
  const scopeId = op.scope === "chart" ? op.chartId : op.target.datasetId;
  const scopeKey = `${op.scope}:${scopeId}`;
  const held: { slot?: DeliverySlot } = {};
  const onLocked = () => {
    held.slot = delivery.reserve(scopeKey);
  };
  try {
    return await db.$transaction(async (tx): Promise<Committed> => {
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
      const { revision, rooms } =
        op.scope === "chart"
          ? {
              revision: await applyChartOp(tx, op, workspaceId, onLocked),
              rooms: [chartRoom(op.chartId)],
            }
          : await applyCellOp(tx, op, workspaceId, onLocked);
      await tx.operation.update({ where: { opId: op.opId }, data: { revision } });
      // Reserved by the lock statement, which every path to here ran.
      const slot = held.slot as DeliverySlot;
      return { duplicate: false, revision, rooms, slot };
    }, TRANSACTION_OPTIONS);
  } catch (err) {
    // Rolled back: release the place in the delivery order without sending anything.
    if (held.slot !== undefined) delivery.settle(scopeKey, held.slot, null);
    throw err;
  }
}

/**
 * `op:submit` (ARCHITECTURE.md sections 4.3 and 10), in this order: the session must still be
 * active; the socket's token bucket must allow it; the payload must be within 16 KB and match
 * the schema; the user must hold `chart.edit` on the stored chart through a joined chart; then
 * one transaction applies it. Only after commit does the sender get the ack and the chart's
 * room (or every room of a chart bound to the dataset) get `op:applied`, in revision order. A
 * rejection reaches the sender as the ack and as `op:rejected`, and nothing is broadcast.
 * Client timestamps are never read; the server's revision is the only order.
 */
export function registerOpHandlers(socket: RealtimeSocket, deps: OpPipelineDeps): void {
  const { db, io, log, delivery, currentSession, endSession } = deps;
  const allow = tokenBucket(OP_RATE_LIMIT);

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
      if (!allow()) {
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
      const committed = await commitOperation(db, delivery, op, userId, workspaceId);
      const { revision } = committed;
      if (committed.duplicate) {
        // Already applied and broadcast when it first committed.
        reply({ ok: true, opId: op.opId, revision });
        return;
      }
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
      delivery.settle(`${op.scope}:${applied.scopeId}`, committed.slot, () => {
        reply({ ok: true, opId: op.opId, revision });
        io.to(committed.rooms).emit("op:applied", applied);
      });
    };

    submit().catch((err: unknown) => {
      if (err instanceof OpRejected) {
        reject(err.code);
        return;
      }
      log.error({ err, opId }, "op:submit failed");
      reject("unavailable");
    });
  });
}
