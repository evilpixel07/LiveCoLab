import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { SESSION_COOKIE } from "@livecolab/server/src/auth/session.js";
import type { ChartJoinAck, OpAppliedPayload, OpSubmitAck } from "@livecolab/shared";
import { io, type Socket } from "socket.io-client";
import type { LoadClient } from "./data.js";
import { summarize, type Summary } from "./stats.js";

/** One edit in this many changes a chart setting; the others change a cell. */
const SETTING_EVERY = 5;
/** How long the last edits may take to reach everyone. */
const SETTLE_MS = 15_000;

export interface EditsResult {
  seconds: number;
  sent: number;
  accepted: number;
  /** Refused edits by code. */
  rejected: Record<string, number>;
  /** Edits that were never answered. */
  unanswered: number;
  /** From sending an edit to a teammate receiving it, in ms. */
  remoteApply: Summary;
  /** From sending an edit to its own answer, in ms. */
  answer: Summary;
  /** Accepted edits a teammate did not receive, or received out of revision order. */
  missing: number;
  outOfOrder: number;
  disconnects: number;
  /** How far this program itself fell behind, in ms; high values make the others unreliable. */
  generatorDelayP99: number;
}

interface Sent {
  at: number;
  client: number;
  received: number;
}

async function connect(origin: string, client: LoadClient): Promise<Socket> {
  const socket = io(origin, {
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
    extraHeaders: { origin, cookie: `${SESSION_COOKIE}=${client.token}` },
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
  });
  const joined = (await socket
    .timeout(20_000)
    .emitWithAck("chart:join", { chartId: client.chart.chartId })) as ChartJoinAck;
  if (!joined.ok) throw new Error(`chart:join was refused: ${joined.code}`);
  return socket;
}

/** Every client edits once a second, each from its own moment within the second. */
export async function runEdits(
  origin: string,
  clients: readonly LoadClient[],
  seconds: number,
): Promise<EditsResult> {
  const sent = new Map<string, Sent>();
  const remote: number[] = [];
  const answers: number[] = [];
  const rejected: Record<string, number> = {};
  const acceptedOps = new Set<string>();
  let answered = 0;
  let outOfOrder = 0;
  let disconnects = 0;
  let ending = false;

  const sockets: Socket[] = [];
  try {
    // A few at a time, as people arrive.
    for (let from = 0; from < clients.length; from += 10) {
      const group = clients.slice(from, from + 10);
      sockets.push(...(await Promise.all(group.map((client) => connect(origin, client)))));
    }
    for (const [index, socket] of sockets.entries()) {
      const revisions = new Map<string, number>();
      socket.on("op:applied", (op: OpAppliedPayload) => {
        const now = performance.now();
        const last = revisions.get(op.scopeId);
        if (last !== undefined && op.revision !== last + 1) outOfOrder += 1;
        revisions.set(op.scopeId, op.revision);
        const origin = sent.get(op.opId);
        if (origin === undefined || origin.client === index) return;
        origin.received += 1;
        remote.push(now - origin.at);
      });
      socket.on("disconnect", () => {
        if (!ending) disconnects += 1;
      });
    }

    const submit = (index: number, count: number) => {
      const client = clients[index];
      const socket = sockets[index];
      if (client === undefined || socket === undefined || !socket.connected) return;
      const { chart } = client;
      const base = { opId: randomUUID(), chartId: chart.chartId, baseRevision: 0 };
      const op =
        count % SETTING_EVERY === 0
          ? {
              ...base,
              kind: "setField",
              scope: "chart",
              target: "axes.x.label",
              value: `Label ${index}-${count}`,
            }
          : {
              ...base,
              kind: "setCell",
              scope: "dataset",
              target: {
                datasetId: chart.datasetId,
                rowId: chart.rowIds[Math.floor(Math.random() * chart.rowIds.length)],
                columnId: chart.valueColumnId,
              },
              value: Math.round(Math.random() * 2000),
            };
      const at = performance.now();
      sent.set(op.opId, { at, client: index, received: 0 });
      socket.emit("op:submit", op, (ack: OpSubmitAck) => {
        answered += 1;
        if (ack.ok) {
          acceptedOps.add(op.opId);
          answers.push(performance.now() - at);
        } else {
          rejected[ack.code] = (rejected[ack.code] ?? 0) + 1;
        }
      });
    };

    const delay = monitorEventLoopDelay({ resolution: 10 });
    delay.enable();
    await Promise.all(
      clients.map(async (_client, index) => {
        await new Promise((done) => setTimeout(done, Math.random() * 1000));
        const start = performance.now();
        for (let count = 0; count < seconds; count += 1) {
          submit(index, count);
          // Against the start, so that a late timer does not slow the pace.
          const next = start + (count + 1) * 1000 - performance.now();
          await new Promise((done) => setTimeout(done, Math.max(next, 0)));
        }
      }),
    );
    delay.disable();

    // Every teammate on the same chart receives every accepted edit.
    const teammates = clients.map(
      ({ chart }) => clients.filter((other) => other.chart === chart).length - 1,
    );
    const missing = () =>
      [...acceptedOps].reduce((sum, opId) => {
        const op = sent.get(opId);
        return op === undefined ? sum : sum + (teammates[op.client] ?? 0) - op.received;
      }, 0);
    const deadline = performance.now() + SETTLE_MS;
    while ((answered < sent.size || missing() > 0) && performance.now() < deadline) {
      await new Promise((done) => setTimeout(done, 100));
    }
    ending = true;
    return {
      seconds,
      sent: sent.size,
      accepted: acceptedOps.size,
      rejected,
      unanswered: sent.size - answered,
      remoteApply: summarize(remote),
      answer: summarize(answers),
      missing: missing(),
      outOfOrder,
      disconnects,
      generatorDelayP99: Math.round(delay.percentile(99) / 1e5) / 10,
    };
  } finally {
    ending = true;
    for (const socket of sockets) socket.close();
  }
}
