import type { Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE, SESSION_IDLE_TTL_MS, hashSessionToken } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, cookieValue, injectWithCsrf } from "../test/http.js";
import { listen, openSocket } from "../test/socket.js";
import { sessionRoom, userRoom } from "./server.js";

// The test setup points DATABASE_URL at TEST_DATABASE_URL and empties the tables first.
const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({ appOrigin: TEST_APP_ORIGIN, db, authRateLimits: NO_AUTH_RATE_LIMITS });
const url = await listen(app);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

const opened: Socket[] = [];
afterEach(() => {
  for (const socket of opened.splice(0)) socket.close();
});

const EMAIL = "handshake@example.com";
const PASSWORD = "a long enough password";
let userId: string;

beforeAll(async () => {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/register",
    payload: { email: EMAIL, displayName: "Handshake", password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  userId = response.json<{ user: { id: string } }>().user.id;
});

async function login(): Promise<string> {
  const response = await injectWithCsrf(app, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: EMAIL, password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return cookieValue(response, SESSION_COOKIE);
}

function sessionId(token: string): Promise<string> {
  return db.session
    .findUniqueOrThrow({ where: { tokenHash: hashSessionToken(token) }, select: { id: true } })
    .then((session) => session.id);
}

async function connect(...args: Parameters<typeof openSocket>): Promise<Socket> {
  const socket = await openSocket(...args);
  opened.push(socket);
  return socket;
}

/** The reason a handshake was refused. Fails the test if it was accepted. */
async function refusal(...args: Parameters<typeof openSocket>): Promise<string> {
  try {
    await connect(...args);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("the handshake was accepted");
}

describe("Socket.IO handshake", () => {
  it("accepts an active session from the app origin and joins its session and user rooms", async () => {
    const token = await login();
    const socket = await connect(url, { session: token });
    expect(socket.connected).toBe(true);

    const id = await sessionId(token);
    const inSession = await app.io.in(sessionRoom(id)).fetchSockets();
    expect(inSession.map((s) => s.id)).toEqual([socket.id]);
    expect(inSession[0]?.data).toEqual({
      sessionId: id,
      userId,
      name: expect.any(String),
      charts: {},
    });
    const inUser = await app.io.in(userRoom(userId)).fetchSockets();
    expect(inUser.map((s) => s.id)).toEqual([socket.id]);
  });

  it("refuses a handshake without a session cookie", async () => {
    expect(await refusal(url)).toBe("unauthenticated");
    expect(await refusal(url, { session: "not-a-session-token" })).toBe("unauthenticated");
  });

  it("refuses a foreign or missing Origin even with an active session", async () => {
    const token = await login();
    // Refused by `allowRequest` with 403 before the upgrade, so the client sees a transport error.
    for (const origin of ["https://evil.example", "http://livecolab.test", null]) {
      expect(await refusal(url, { session: token, origin }), String(origin)).toBe(
        "websocket error",
      );
    }
    // The same session from the app origin is accepted, so the Origin was the reason.
    expect((await connect(url, { session: token })).connected).toBe(true);
  });

  it("refuses a session that was signed out", async () => {
    const token = await login();
    const logout = await injectWithCsrf(app, {
      method: "POST",
      url: "/api/auth/logout",
      cookies: { [SESSION_COOKIE]: token },
    });
    expect(logout.statusCode).toBe(204);

    expect(await refusal(url, { session: token })).toBe("unauthenticated");
  });

  it("refuses a session past its absolute or idle expiry", async () => {
    const absolute = await login();
    await db.session.update({
      where: { tokenHash: hashSessionToken(absolute) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const idle = await login();
    await db.session.update({
      where: { tokenHash: hashSessionToken(idle) },
      data: { lastSeenAt: new Date(Date.now() - SESSION_IDLE_TTL_MS - 1000) },
    });

    expect(await refusal(url, { session: absolute })).toBe("unauthenticated");
    expect(await refusal(url, { session: idle })).toBe("unauthenticated");
  });
});
