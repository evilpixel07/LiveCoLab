import type { SharedChart } from "@livecolab/shared";
import type { Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSharedChart, watchSharedChart } from "./sharedChart";

const CHART: SharedChart = {
  title: "Visits",
  type: "bar",
  config: {},
  columns: [],
  rows: [],
  failed: false,
  filtered: false,
  version: "1.1",
};

/** A socket whose server side the test plays. */
class FakeSocket {
  active = true;
  connects = 0;
  disconnected = false;
  private handlers = new Map<string, (payload: unknown) => void>();
  on(event: string, handler: (payload: unknown) => void) {
    this.handlers.set(event, handler);
  }
  off(event: string) {
    this.handlers.delete(event);
  }
  connect() {
    this.connects += 1;
  }
  disconnect() {
    this.disconnected = true;
  }
  receive(event: string, payload?: unknown) {
    this.handlers.get(event)?.(payload);
  }
}

function watch() {
  const socket = new FakeSocket();
  const seen: unknown[] = [];
  const stop = watchSharedChart(socket as unknown as Socket, {
    chart: (chart) => seen.push(chart.title),
    live: (live) => seen.push(live),
    ended: (reason) => seen.push(reason),
  });
  return { socket, seen, stop };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("watchSharedChart", () => {
  it("shows newer copies and whether the connection is up", () => {
    const { socket, seen } = watch();
    socket.receive("connect");
    socket.receive("view:chart", CHART);
    socket.receive("view:chart", { title: "not a chart" });
    socket.receive("disconnect", "transport close");
    vi.advanceTimersByTime(60_000);
    expect(seen).toEqual([true, "Visits", false]);
    // Socket.IO reconnects by itself after a lost connection.
    expect(socket.connects).toBe(0);
  });

  it("stops for good when the server says why it is over", () => {
    for (const [event, payload] of [
      ["view:ended", { reason: "gone" }],
      ["connect_error", new Error("gone")],
    ] as const) {
      const { socket, seen } = watch();
      socket.receive(event, payload);
      socket.receive("disconnect", "io server disconnect");
      vi.advanceTimersByTime(60_000);
      expect(seen).toEqual(["gone"]);
      expect(socket).toMatchObject({ disconnected: true, connects: 0 });
    }
  });

  it("tries again after a restart and after a refusal that may pass", () => {
    const { socket, stop } = watch();
    socket.receive("disconnect", "io server disconnect");
    vi.advanceTimersByTime(2000);
    expect(socket.connects).toBe(1);
    socket.active = false;
    socket.receive("connect_error", new Error("rate_limited"));
    vi.advanceTimersByTime(4000);
    expect(socket.connects).toBe(2);
    socket.receive("connect_error", new Error("unavailable"));
    stop();
    vi.advanceTimersByTime(60_000);
    expect(socket.connects).toBe(2);
  });
});

describe("openSharedChart", () => {
  it("turns each answer into what the page shows", async () => {
    const answer = async (status: number, body: unknown) => {
      vi.stubGlobal("fetch", () => Promise.resolve(Response.json(body, { status })));
      return (await openSharedChart("token")).status;
    };
    expect(await answer(200, { chart: CHART, app: null })).toBe("ready");
    expect(await answer(200, { chart: {} })).toBe("failed");
    expect(await answer(404, { error: "gone" })).toBe("gone");
    expect(await answer(401, { error: "unauthenticated" })).toBe("unauthenticated");
    expect(await answer(403, { error: "forbidden" })).toBe("forbidden");
    expect(await answer(429, {})).toBe("rate_limited");
    expect(await answer(500, null)).toBe("failed");
    vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
    expect((await openSharedChart("token")).status).toBe("failed");
  });
});
