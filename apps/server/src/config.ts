import { z } from "zod";
import { EncryptionKey } from "./security/crypto.js";
import { DEFAULT_CHECKPOINTS, type CheckpointThresholds } from "./versions/checkpoints.js";

// A variable copied from .env.example with no value counts as unset.
const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(65535).default(3000)),
  DATABASE_URL: z.preprocess(
    emptyToUndefined,
    z.string({ error: "DATABASE_URL is required" }).min(1),
  ),
  APP_ORIGIN: z.preprocess(emptyToUndefined, z.string().optional()),
  OP_RETENTION: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).optional()),
  CHECKPOINT_IDLE_MS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).optional()),
  CHECKPOINT_MAX_OPS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).optional()),
  TRUST_PROXY_HOPS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).default(0)),
  DATA_ENCRYPTION_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  REDIS_URL: z.preprocess(
    emptyToUndefined,
    z
      .url({ protocol: /^rediss?$/, error: "REDIS_URL must be a redis:// or rediss:// URL" })
      .optional(),
  ),
  TEST_API_ORIGIN: z.preprocess(emptyToUndefined, z.string().optional()),
  TEST_API_REFRESH_INTERVAL_MS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).optional(),
  ),
  TEST_REGISTER_LIMIT_PER_HOUR: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).optional(),
  ),
  TEST_INVITE_LIMIT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).optional()),
});

/**
 * How many of the newest operations per chart and per dataset a rejoining client may catch up
 * on with `chart:replay` when `OP_RETENTION` is unset (PRD decision D3).
 */
export const DEFAULT_OP_RETENTION = 1000;

/** The app's public origin in development when APP_ORIGIN is unset: the Vite dev server. */
export const DEVELOPMENT_APP_ORIGIN = "http://localhost:5173";

export interface Config {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  /**
   * The app's public origin, such as `https://livecolab.example`. Links the server hands out
   * (invite links) are built from it, never from the request's Host header.
   */
  appOrigin: string;
  /**
   * How many of the newest operations per chart and per dataset a reconnecting client may catch
   * up on with a replay instead of a full snapshot (PRD decision D3). `OP_RETENTION`; default
   * 1,000.
   */
  opRetention: number;
  /**
   * When a chart gets an automatic version: this long after its last change
   * (`CHECKPOINT_IDLE_MS`; default 60 s), or after this many changes (`CHECKPOINT_MAX_OPS`;
   * default 50).
   */
  checkpoints: CheckpointThresholds;
  /**
   * How many reverse proxies in front of the server append to `X-Forwarded-For`
   * (`TRUST_PROXY_HOPS`; default 0, so the header is ignored). The client IP is read that many
   * entries from the right, so addresses a client writes into the header itself are never used.
   * Render sets it to 1 (PRD decision D26).
   */
  trustProxyHops: number;
  /**
   * Registrations allowed per IP per hour instead of the default 5, so the end-to-end suite can
   * create more accounts than one hour's limit. Honored only when NODE_ENV is test.
   */
  testRegisterLimitPerHour?: number;
  /** Invites one admin may create at once instead of 30, likewise; only in NODE_ENV test. */
  testInviteLimit?: number;
  /**
   * A loopback origin the public API connectors call instead of the real providers
   * (`TEST_API_ORIGIN`), so the end-to-end suite can mock them. Honored only when NODE_ENV is
   * test.
   */
  testApiOrigin?: string;
  /** Redis, which joins several instances together (`REDIS_URL`). Unset: this is the only one. */
  redisUrl?: string;
  /** Milliseconds between fetches of one API source instead of 30 s; only in NODE_ENV test. */
  testApiRefreshIntervalMs?: number;
  /**
   * The AES-256-GCM key for stored API credentials (`DATA_ENCRYPTION_KEY`, SEC-06): 32 bytes,
   * base64. Required in production (render.yaml generates it); optional elsewhere, since neither
   * current provider stores a credential. Checked at startup so a bad key fails the deploy.
   */
  dataEncryptionKey?: EncryptionKey;
}

const ORIGIN_EXAMPLE = "APP_ORIGIN must be an origin such as https://livecolab.example.";

/**
 * Validates APP_ORIGIN: an http or https origin with no path, query, fragment, or credentials
 * (https in production). Only development may leave it unset, and then gets
 * `DEVELOPMENT_APP_ORIGIN`.
 */
function parseAppOrigin(value: string | undefined, nodeEnv: Config["nodeEnv"]): string {
  if (value === undefined) {
    if (nodeEnv === "development") return DEVELOPMENT_APP_ORIGIN;
    throw new Error(`APP_ORIGIN is required when NODE_ENV is ${nodeEnv} (see .env.example).`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(ORIGIN_EXAMPLE);
  }
  const isOrigin =
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    !value.includes("?") &&
    !value.includes("#");
  if (!isOrigin) throw new Error(ORIGIN_EXAMPLE);
  if (nodeEnv === "production" && url.protocol !== "https:") {
    throw new Error("APP_ORIGIN must use https in production.");
  }
  return url.origin;
}

function parseEncryptionKey(
  value: string | undefined,
  nodeEnv: Config["nodeEnv"],
): EncryptionKey | undefined {
  if (value === undefined) {
    if (nodeEnv === "production") {
      throw new Error("DATA_ENCRYPTION_KEY is required in production (see .env.example).");
    }
    return undefined;
  }
  return EncryptionKey.fromBase64(value);
}

/** Validates TEST_API_ORIGIN, so a test server's connectors call only this machine. */
function parseTestApiOrigin(value: string | undefined): string | undefined {
  if (value !== undefined && !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value)) {
    throw new Error("TEST_API_ORIGIN must look like http://127.0.0.1:3101.");
  }
  return value;
}

/** Reads and validates server settings from environment variables. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.parse(env);
  const isTest = parsed.NODE_ENV === "test";
  return {
    nodeEnv: parsed.NODE_ENV,
    // Render needs every interface; local runs stay on loopback unless HOST says otherwise.
    host: parsed.HOST ?? (parsed.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1"),
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    appOrigin: parseAppOrigin(parsed.APP_ORIGIN, parsed.NODE_ENV),
    opRetention: parsed.OP_RETENTION ?? DEFAULT_OP_RETENTION,
    checkpoints: {
      idleMs: parsed.CHECKPOINT_IDLE_MS ?? DEFAULT_CHECKPOINTS.idleMs,
      maxOps: parsed.CHECKPOINT_MAX_OPS ?? DEFAULT_CHECKPOINTS.maxOps,
    },
    trustProxyHops: parsed.TRUST_PROXY_HOPS,
    redisUrl: parsed.REDIS_URL,
    testRegisterLimitPerHour: isTest ? parsed.TEST_REGISTER_LIMIT_PER_HOUR : undefined,
    testInviteLimit: isTest ? parsed.TEST_INVITE_LIMIT : undefined,
    testApiOrigin: isTest ? parseTestApiOrigin(parsed.TEST_API_ORIGIN) : undefined,
    testApiRefreshIntervalMs: isTest ? parsed.TEST_API_REFRESH_INTERVAL_MS : undefined,
    dataEncryptionKey: parseEncryptionKey(parsed.DATA_ENCRYPTION_KEY, parsed.NODE_ENV),
  };
}
