import { z } from "zod";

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
  TEST_REGISTER_LIMIT_PER_HOUR: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).optional(),
  ),
});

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
   * Registrations allowed per IP per hour instead of the default 5, so the end-to-end suite can
   * create more accounts than one hour's limit. Honored only when NODE_ENV is test.
   */
  testRegisterLimitPerHour?: number;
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

/** Reads and validates server settings from environment variables. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.parse(env);
  return {
    nodeEnv: parsed.NODE_ENV,
    // Render needs every interface; local runs stay on loopback unless HOST says otherwise.
    host: parsed.HOST ?? (parsed.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1"),
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    appOrigin: parseAppOrigin(parsed.APP_ORIGIN, parsed.NODE_ENV),
    testRegisterLimitPerHour:
      parsed.NODE_ENV === "test" ? parsed.TEST_REGISTER_LIMIT_PER_HOUR : undefined,
  };
}
