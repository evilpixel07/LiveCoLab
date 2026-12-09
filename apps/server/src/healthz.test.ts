import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

const app = await buildApp();

afterAll(async () => {
  await app.close();
});

describe("GET /healthz", () => {
  it("returns 200 with ok: true and a request ID", async () => {
    const response = await app.inject({ method: "GET", url: "/healthz" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});
