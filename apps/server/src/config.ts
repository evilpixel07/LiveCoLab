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
  TEST_REGISTER_LIMIT_PER_HOUR: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(1).optional(),
  ),
});

export interface Config {
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  databaseUrl: string;
  /**
   * Registrations allowed per IP per hour instead of the default 5, so the end-to-end suite can
   * create more accounts than one hour's limit. Honored only when NODE_ENV is test.
   */
  testRegisterLimitPerHour?: number;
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
    testRegisterLimitPerHour:
      parsed.NODE_ENV === "test" ? parsed.TEST_REGISTER_LIMIT_PER_HOUR : undefined,
  };
}
