import { describe, expect, it } from "vitest";
import { DEVELOPMENT_APP_ORIGIN, loadConfig } from "./config.js";

const base = { DATABASE_URL: "postgresql://localhost/x" };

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
