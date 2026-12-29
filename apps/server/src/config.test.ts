import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { DEVELOPMENT_APP_ORIGIN, loadConfig } from "./config.js";

// A throwaway key made per run; no key is ever written into the tests.
const KEY = randomBytes(32).toString("base64");
const base = { DATABASE_URL: "postgresql://localhost/x", DATA_ENCRYPTION_KEY: KEY };

describe("APP_ORIGIN", () => {
  it("normalizes a configured origin", () => {
    const env = { ...base, NODE_ENV: "production", APP_ORIGIN: "https://App.Example/" };
    expect(loadConfig(env).appOrigin).toBe("https://app.example");
    expect(
      loadConfig({ ...base, NODE_ENV: "test", APP_ORIGIN: "http://127.0.0.1:3100" }).appOrigin,
    ).toBe("http://127.0.0.1:3100");
  });

  it("uses the documented Vite dev origin only in development when unset", () => {
    expect(loadConfig({ ...base, NODE_ENV: "development", APP_ORIGIN: "" }).appOrigin).toBe(
      DEVELOPMENT_APP_ORIGIN,
    );
    for (const NODE_ENV of ["test", "production"]) {
      expect(() => loadConfig({ ...base, NODE_ENV })).toThrow(
        `APP_ORIGIN is required when NODE_ENV is ${NODE_ENV}`,
      );
    }
  });

  it("rejects values that are not a bare http or https origin", () => {
    for (const APP_ORIGIN of [
      "livecolab.example",
      "ftp://livecolab.example",
      "https://livecolab.example/app",
      "https://livecolab.example/?",
      "https://livecolab.example/#x",
      "https://user:pass@livecolab.example",
    ]) {
      expect(() => loadConfig({ ...base, APP_ORIGIN }), APP_ORIGIN).toThrow(
        "APP_ORIGIN must be an origin",
      );
    }
    expect(() =>
      loadConfig({ ...base, NODE_ENV: "production", APP_ORIGIN: "http://livecolab.example" }),
    ).toThrow("APP_ORIGIN must use https in production.");
  });
});
describe("TRUST_PROXY_HOPS", () => {
  it("defaults to 0 and accepts a whole number of hops", () => {
    expect(loadConfig({ ...base, TRUST_PROXY_HOPS: "" }).trustProxyHops).toBe(0);
    expect(loadConfig({ ...base, TRUST_PROXY_HOPS: "1" }).trustProxyHops).toBe(1);
    for (const TRUST_PROXY_HOPS of ["-1", "1.5", "true"]) {
      expect(() => loadConfig({ ...base, TRUST_PROXY_HOPS }), TRUST_PROXY_HOPS).toThrow();
    }
  });
});

describe("DATA_ENCRYPTION_KEY", () => {
  const production = { ...base, NODE_ENV: "production", APP_ORIGIN: "https://app.example" };

  it("is required in production and optional elsewhere", () => {
    expect(() => loadConfig({ ...production, DATA_ENCRYPTION_KEY: "" })).toThrow(
      "DATA_ENCRYPTION_KEY is required in production",
    );
    const development = loadConfig({ DATABASE_URL: base.DATABASE_URL, NODE_ENV: "development" });
    expect(development.dataEncryptionKey).toBeUndefined();
  });

  it("accepts 32 bytes in base64 or base64url and never shows the key", () => {
    const urlSafe = randomBytes(32).toString("base64url");
    for (const DATA_ENCRYPTION_KEY of [KEY, urlSafe]) {
      const config = loadConfig({ ...production, DATA_ENCRYPTION_KEY });
      expect(config.dataEncryptionKey).toBeDefined();
      expect(JSON.stringify(config)).not.toContain(DATA_ENCRYPTION_KEY);
    }
  });

  it("refuses other lengths and non-base64 text without repeating the value", () => {
    const short = randomBytes(24).toString("base64");
    const long = randomBytes(33).toString("base64");
    for (const DATA_ENCRYPTION_KEY of [short, long, "not a key!", "a".repeat(44)]) {
      let message = "";
      try {
        loadConfig({ ...production, DATA_ENCRYPTION_KEY });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe("DATA_ENCRYPTION_KEY must be 32 random bytes, base64 encoded.");
      expect(message).not.toContain(DATA_ENCRYPTION_KEY);
    }
  });
});

describe("the end-to-end suite's API mock", () => {
  const mock = { TEST_API_ORIGIN: "http://127.0.0.1:3101", TEST_API_REFRESH_INTERVAL_MS: "0" };
  const origin = { APP_ORIGIN: "https://livecolab.example" };

  it("is honored only in test, and only on this machine", () => {
    const test = loadConfig({ ...base, ...origin, ...mock, NODE_ENV: "test" });
    expect(test).toMatchObject({
      testApiOrigin: "http://127.0.0.1:3101",
      testApiRefreshIntervalMs: 0,
    });
    for (const NODE_ENV of ["production", "development"]) {
      const other = loadConfig({ ...base, ...origin, ...mock, NODE_ENV });
      expect(other.testApiOrigin).toBeUndefined();
      expect(other.testApiRefreshIntervalMs).toBeUndefined();
    }
    for (const TEST_API_ORIGIN of ["https://evil.example", "http://127.0.0.1:3101/x"]) {
      expect(() => loadConfig({ ...base, ...origin, NODE_ENV: "test", TEST_API_ORIGIN })).toThrow(
        "TEST_API_ORIGIN must look like",
      );
    }
  });
});

describe("the end-to-end suite's looser limits", () => {
  it("are honored only in test", () => {
    const limits = { TEST_REGISTER_LIMIT_PER_HOUR: "60", TEST_INVITE_LIMIT: "200" };
    const load = (NODE_ENV: string) =>
      loadConfig({ ...base, ...limits, NODE_ENV, APP_ORIGIN: "https://livecolab.example" });
    expect(load("test")).toMatchObject({ testRegisterLimitPerHour: 60, testInviteLimit: 200 });
    for (const NODE_ENV of ["production", "development"]) {
      expect(load(NODE_ENV).testRegisterLimitPerHour).toBeUndefined();
      expect(load(NODE_ENV).testInviteLimit).toBeUndefined();
    }
  });
});
