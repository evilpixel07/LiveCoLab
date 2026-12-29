import { createAdapter } from "@socket.io/redis-adapter";
import type { FastifyBaseLogger } from "fastify";
import { Redis } from "ioredis";
import type { AccessScope } from "./revocation.js";
import type { RealtimeServer } from "./server.js";

// Several instances of the server (ARCHITECTURE.md section 14, PRD D73), when REDIS_URL is set.
// Room broadcasts reach every instance through the Redis adapter. What an instance does with its
// own sockets (cutting off access, sending charts to link viewers, listing who is on a chart) it
// must do itself, so the instance where something changed tells the others here.

/** What instances tell each other. Never a client event: it arrives through Redis only. */
export interface InterServerEvents {
  "access:recompute": (scope: AccessScope) => void;
  "chat:recheck": (userId: string) => void;
  "viewers:changed": (rooms: string[]) => void;
  "presence:changed": (chartId: string) => void;
}

export interface RedisClients {
  /** For rate limits: a command fails at once rather than wait for a lost connection. */
  commands: Redis;
  pub: Redis;
  sub: Redis;
  close(): void;
}

export function connectRedis(url: string, log: FastifyBaseLogger): RedisClients {
  const failFast = { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 1_000 };
  const retryStrategy = (attempt: number) => Math.min(attempt * 200, 2_000);
  const commands = new Redis(url, { ...failFast, retryStrategy });
  const pub = new Redis(url, { ...failFast, retryStrategy });
  // Keeps its subscriptions and takes them up again after a lost connection.
  const sub = new Redis(url, { maxRetriesPerRequest: null, retryStrategy });
  for (const [name, client] of Object.entries({ commands, pub, sub })) {
    let down = false;
    // Once per outage, not once per attempt. Only the message: the error of a refused sign-in
    // also holds the command, and with it the password.
    client.on("error", (err: Error) => {
      if (!down) log.error({ reason: err.message, client: name }, "Redis connection failed");
      down = true;
    });
    client.on("ready", () => {
      if (down) log.info({ client: name }, "Redis connection is back");
      down = false;
    });
  }
  // The adapter does not wait for what it sends, so a failure there would end the process.
  const publish = pub.publish.bind(pub);
  pub.publish = ((channel: string, message: string) =>
    publish(channel, message).catch(() => 0)) as typeof pub.publish;
  return {
    commands,
    pub,
    sub,
    close() {
      for (const client of [commands, pub, sub]) client.disconnect();
    },
  };
}

const clustered = new WeakSet<object>();

/** Joins this instance to the others. Call before the server listens. */
export function joinCluster(io: RealtimeServer, { pub, sub }: RedisClients): void {
  io.adapter(createAdapter(pub, sub));
  clustered.add(io);
  let subscribed = false;
  sub.on("ready", () => {
    // While Redis was away this instance's clients missed what happened on the others. They
    // connect again by themselves, and rejoining brings each one up to date.
    if (subscribed) reconnectClients(io);
    subscribed = true;
  });
}

function reconnectClients(io: RealtimeServer): void {
  const connections = new Set(
    [...io.of("/").sockets.values(), ...io.of("/view").sockets.values()].map(({ conn }) => conn),
  );
  for (const connection of connections) connection.close();
}

export function isClustered(io: object): boolean {
  return clustered.has(io);
}

/** Tells the other instances. Does nothing when there are none. */
export function tellOthers<E extends keyof InterServerEvents>(
  io: object,
  event: E,
  ...args: Parameters<InterServerEvents[E]>
): void {
  if (!clustered.has(io)) return;
  (io as { serverSideEmit(event: string, ...args: unknown[]): boolean }).serverSideEmit(
    event,
    ...args,
  );
}
