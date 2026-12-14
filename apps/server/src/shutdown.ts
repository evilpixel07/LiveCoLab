import type { FastifyInstance } from "fastify";

/**
 * How long a shutdown waits for operations already received to commit and be acknowledged:
 * 10 s (PROPOSAL, ARCHITECTURE.md section 13). It fits in Render's 30 s shutdown window together
 * with the HTTP close.
 */
export const SHUTDOWN_DRAIN_MS = 10_000;

/**
 * Shuts the app down gracefully on `SIGTERM` (a Render deploy or restart): refuse new socket
 * connections, tell every socket `server:shutdown` so clients show "Reconnecting…" and stop
 * sending, wait up to `drainMs` for in-flight operations to commit and be acknowledged, then close
 * the sockets and the HTTP server (which stops taking requests and finishes the ones in progress).
 * Clients reconnect, to the new instance after a deploy, and resync. The caller then closes the
 * database pool.
 */
export async function shutDown(
  app: FastifyInstance,
  drainMs: number = SHUTDOWN_DRAIN_MS,
): Promise<void> {
  const started = Date.now();
  const drained = await app.drainRealtime(drainMs);
  const waitedMs = Date.now() - started;
  if (drained) app.log.info({ waitedMs }, "shutdown: in-flight operations finished");
  else app.log.warn({ waitedMs }, "shutdown: operations still in flight; closing anyway");
  await app.close();
}
