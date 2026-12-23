import {
  publicChartResponseSchema,
  sharedChartSchema,
  viewEndedPayloadSchema,
  SHARE_END_REASONS,
  type SharedChart,
  type ShareEndReason,
} from "@livecolab/shared";
import { useCallback, useEffect, useState } from "react";
import { io, type Socket } from "socket.io-client";
import { getJson } from "../lib/api";
import { RECONNECT_BACKOFF, backoffDelay } from "../realtime/socket";

// A chart opened through a share link (COL-05): loaded once, then replaced whenever the server
// sends it again after a change.

export type SharedView =
  | { status: "loading" }
  | {
      status: "ready";
      chart: SharedChart;
      /** Where the chart is in the app, for a members link. */
      app: { workspaceId: string; chartId: string } | null;
      /** False while the live connection is down; the chart may be out of date. */
      live: boolean;
    }
  | { status: ShareEndReason | "rate_limited" | "failed" };

const isEndReason = (reason: unknown): reason is ShareEndReason =>
  (SHARE_END_REASONS as readonly unknown[]).includes(reason);

/** Opens the chart once: what to show, by the server's answer. */
export async function openSharedChart(token: string): Promise<SharedView> {
  try {
    const { status, body } = await getJson(`/api/public/${encodeURIComponent(token)}/chart`);
    const parsed = publicChartResponseSchema.safeParse(body);
    if (status === 200 && parsed.success) return { status: "ready", ...parsed.data, live: true };
    if (status === 429) return { status: "rate_limited" };
    const { error } = (body ?? {}) as { error?: unknown };
    return { status: isEndReason(error) ? error : "failed" };
  } catch {
    return { status: "failed" };
  }
}

/** A viewer's connection. `auth` runs for each attempt, so a reconnect names what is shown now. */
function connectViewer(auth: () => { token: string; version: string }): Socket {
  return io("/view", {
    transports: ["websocket"],
    forceNew: true,
    auth: (send) => send(auth()),
    reconnectionDelay: RECONNECT_BACKOFF.minMs,
    reconnectionDelayMax: RECONNECT_BACKOFF.maxMs,
    randomizationFactor: RECONNECT_BACKOFF.jitter,
  });
}

/**
 * Keeps an opened chart current through `socket`: each newer copy, whether the connection is up,
 * and why the server ended it. A refusal that may pass, such as a rate limit, is tried again.
 * Returns the function that stops and disconnects.
 */
export function watchSharedChart(
  socket: Socket,
  on: {
    chart: (chart: SharedChart) => void;
    live: (live: boolean) => void;
    ended: (reason: ShareEndReason) => void;
  },
): () => void {
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const end = (reason: ShareEndReason) => {
    stop();
    on.ended(reason);
  };
  const onChart = (payload: unknown) => {
    const parsed = sharedChartSchema.safeParse(payload);
    if (parsed.success) on.chart(parsed.data);
  };
  const onEnded = (payload: unknown) => {
    end(viewEndedPayloadSchema.safeParse(payload).data?.reason ?? "gone");
  };
  const tryAgain = () => {
    clearTimeout(retry);
    retry = setTimeout(() => socket.connect(), backoffDelay(attempt));
    attempt += 1;
  };
  const onRefused = (err: Error) => {
    if (isEndReason(err.message)) end(err.message);
    // Socket.IO goes on by itself after a network failure, but not after a refusal.
    else if (!socket.active) tryAgain();
  };
  const onConnect = () => {
    attempt = 0;
    on.live(true);
  };
  const onDisconnect = (reason: string) => {
    on.live(false);
    // A deploy or restart, or a lost race with one; Socket.IO does not retry these.
    if (reason === "io server disconnect") tryAgain();
  };
  socket.on("view:chart", onChart);
  socket.on("view:ended", onEnded);
  socket.on("connect", onConnect);
  socket.on("disconnect", onDisconnect);
  socket.on("connect_error", onRefused);
  function stop() {
    clearTimeout(retry);
    socket.off("view:chart", onChart);
    socket.off("view:ended", onEnded);
    socket.off("connect", onConnect);
    socket.off("disconnect", onDisconnect);
    socket.off("connect_error", onRefused);
    socket.disconnect();
  }
  return stop;
}

export function useSharedChart(token: string): { view: SharedView; reload: () => void } {
  const [state, setState] = useState<{ token: string; view: SharedView } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stopped = false;
    let stop: (() => void) | undefined;
    const show = (view: SharedView) => setState({ token, view });
    void openSharedChart(token).then((opened) => {
      if (stopped) return;
      show(opened);
      if (opened.status !== "ready") return;
      let ready = opened;
      const update = (change: Partial<typeof opened>) => {
        ready = { ...ready, ...change };
        show(ready);
      };
      stop = watchSharedChart(
        connectViewer(() => ({ token, version: ready.chart.version })),
        {
          chart: (chart) => update({ chart }),
          live: (live) => update({ live }),
          ended: (status) => show({ status }),
        },
      );
    });
    return () => {
      stopped = true;
      stop?.();
    };
  }, [token, attempt]);
  const reload = useCallback(() => {
    setState(null);
    setAttempt((count) => count + 1);
  }, []);
  return { view: state?.token === token ? state.view : { status: "loading" }, reload };
}
