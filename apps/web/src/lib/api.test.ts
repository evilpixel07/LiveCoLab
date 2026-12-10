import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endSession, startSession } from "../auth/session";
import { clearCsrfToken, postJson } from "./api";

const USER = { id: "u1", email: "ada@example.com", displayName: "Ada" };

type Reply = { status: number; body?: unknown };

/** A fake server: hands out numbered CSRF tokens and answers POSTs from a queue. */
function fakeServer() {
  const calls: { path: string; token?: string }[] = [];
  const replies: Reply[] = [];
  let issued = 0;
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ path, token: headers["x-csrf-token"] });
    if (path === "/api/auth/csrf") {
      issued += 1;
      return Response.json({ token: `token-${issued}` });
    }
    const reply = replies.shift() ?? { status: 204 };
    return reply.body === undefined
      ? new Response(null, { status: reply.status })
      : Response.json(reply.body, { status: reply.status });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    reply: (...next: Reply[]) => replies.push(...next),
    /** Paths requested so far, with the token sent on each POST. */
    log: () => calls.map((c) => (c.token === undefined ? c.path : `${c.path} ${c.token}`)),
  };
}

const csrfRejection = (code: string): Reply => ({
  status: 403,
  body: { statusCode: 403, code, error: "Forbidden", message: "Invalid csrf token" },
});

let server: ReturnType<typeof fakeServer>;

beforeEach(() => {
  clearCsrfToken();
  server = fakeServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CSRF token on demand", () => {
  it("is not fetched until the first mutation, then reused", async () => {
    expect(server.log()).toEqual([]);
    await postJson("/api/a");
    await postJson("/api/b");
    expect(server.log()).toEqual(["/api/auth/csrf", "/api/a token-1", "/api/b token-1"]);
  });

  it("is cleared and fetched again after sign-in", async () => {
    server.reply(
      { status: 401, body: { error: "invalid_credentials" } },
      { status: 200, body: { user: USER } },
    );
    // A failed sign-in does not change the session, so its token is kept.
    expect((await startSession("/api/auth/login", {})).user).toBeNull();
    expect((await startSession("/api/auth/login", {})).user).toEqual(USER);
    await postJson("/api/a");
    expect(server.log()).toEqual([
      "/api/auth/csrf",
      "/api/auth/login token-1",
      "/api/auth/login token-1",
      "/api/auth/csrf",
      "/api/a token-2",
    ]);
  });

  it("is cleared and fetched again after registration", async () => {
    server.reply({ status: 201, body: { user: USER } });
    await startSession("/api/auth/register", {});
    await postJson("/api/a");
    expect(server.log()).toEqual([
      "/api/auth/csrf",
      "/api/auth/register token-1",
      "/api/auth/csrf",
      "/api/a token-2",
    ]);
  });

  it("is cleared and fetched again after sign-out, also when the session had already ended", async () => {
    server.reply({ status: 204 }, { status: 401, body: { error: "unauthenticated" } });
    expect(await endSession()).toBe(true);
    expect(await endSession()).toBe(true);
    await postJson("/api/a");
    expect(server.log()).toEqual([
      "/api/auth/csrf",
      "/api/auth/logout token-1",
      "/api/auth/csrf",
      "/api/auth/logout token-2",
      "/api/auth/csrf",
      "/api/a token-3",
    ]);
  });

  it("is cleared after a 401 that means the session ended", async () => {
    server.reply({ status: 401, body: { error: "unauthenticated" } });
    await postJson("/api/a");
    await postJson("/api/b");
    expect(server.log()).toEqual([
      "/api/auth/csrf",
      "/api/a token-1",
      "/api/auth/csrf",
      "/api/b token-2",
    ]);
  });

  it.each(["FST_CSRF_INVALID_TOKEN", "FST_CSRF_MISSING_SECRET"])(
    "retries once with a fresh token after a %s rejection",
    async (code) => {
      server.reply(csrfRejection(code), { status: 200, body: { ok: true } });
      const response = await postJson("/api/a", { n: 1 });
      expect(response).toEqual({ status: 200, body: { ok: true } });
      await postJson("/api/b");
      expect(server.log()).toEqual([
        "/api/auth/csrf",
        "/api/a token-1",
        "/api/auth/csrf",
        "/api/a token-2",
        "/api/b token-2",
      ]);
    },
  );

  it("returns a second CSRF rejection without retrying again, and fetches a fresh token next time", async () => {
    const rejection = csrfRejection("FST_CSRF_INVALID_TOKEN");
    server.reply(rejection, rejection);
    expect((await postJson("/api/a")).status).toBe(403);
    await postJson("/api/b");
    expect(server.log()).toEqual([
      "/api/auth/csrf",
      "/api/a token-1",
      "/api/auth/csrf",
      "/api/a token-2",
      "/api/auth/csrf",
      "/api/b token-3",
    ]);
  });

  it("does not retry or clear the token for other failures", async () => {
    server.reply(
      { status: 403, body: { error: "forbidden" } },
      { status: 400, body: { error: "invalid_input", fields: {} } },
      { status: 401, body: { error: "invalid_credentials" } },
      { status: 500 },
    );
    for (const path of ["/api/a", "/api/b", "/api/c", "/api/d"]) await postJson(path);
    expect(server.log()).toEqual([
      "/api/auth/csrf",
      "/api/a token-1",
      "/api/b token-1",
      "/api/c token-1",
      "/api/d token-1",
    ]);
  });
});
