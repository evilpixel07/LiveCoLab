import {
  chartComparisonResponseSchema,
  comparisonUpdatedPayloadSchema,
  type ChartComparison,
} from "@livecolab/shared";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Socket } from "socket.io-client";
import { getJson } from "../lib/api";

// The rows of the dataset a chart compares with (EXP-04). They are view-only here and loaded
// apart from the chart: again whenever the server says they changed, and after every rejoin,
// since a notice may have been missed while disconnected.

export type ComparisonView =
  | { status: "none" | "loading" | "unavailable" }
  | { status: "ready"; data: LoadedComparison }
  /** `data` is what was loaded before, if anything. */
  | { status: "failed"; data: LoadedComparison | null };

export type LoadedComparison = Extract<ChartComparison, { status: "ok" }>;

/** What loading gives: the chart's comparison as stored, or that it could not be read. */
export type ComparisonAnswer = { ok: true; comparison: ChartComparison | null } | { ok: false };

/** Changes that follow each other closely are loaded together. */
export const RELOAD_DELAY_MS = 300;

const NONE: ComparisonView = { status: "none" };

export class ComparisonStore {
  private wanted: string | null = null;
  private view: ComparisonView = NONE;
  private loading = false;
  /** Load once more after the load that is running. */
  private again = false;
  /** The newest revision the server told about. */
  private told = 0;
  private cancel: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly load: () => Promise<ComparisonAnswer>,
    private readonly schedule: (task: () => void, ms: number) => () => void = (task, ms) => {
      const timer = setTimeout(task, ms);
      return () => clearTimeout(timer);
    },
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getView = (): ComparisonView => this.view;

  /** The dataset the chart's settings name now, or null for no comparison. */
  setDataset(datasetId: string | null): void {
    if (datasetId === this.wanted) return;
    this.wanted = datasetId;
    this.told = 0;
    this.show(datasetId === null ? NONE : { status: "loading" });
    this.reload();
  }

  /** `comparison:updated` */
  onUpdated(payload: unknown): void {
    const parsed = comparisonUpdatedPayloadSchema.safeParse(payload);
    if (!parsed.success || parsed.data.datasetId !== this.wanted) return;
    this.told = Math.max(this.told, parsed.data.datasetRevision);
    // A load that is running compares with `told` when it ends.
    if (!this.loading && this.told > this.shownRevision()) this.reload(RELOAD_DELAY_MS);
  }

  /** Loads again now, or right after a load that is running. */
  reload(delay = 0): void {
    if (this.wanted === null) return;
    if (this.loading) {
      this.again = true;
      return;
    }
    if (delay > 0) {
      this.cancel ??= this.schedule(() => {
        this.cancel = null;
        this.run();
      }, delay);
      return;
    }
    this.stop();
    this.run();
  }

  /** Drops a load that has not started. */
  stop(): void {
    this.cancel?.();
    this.cancel = null;
  }

  private shownRevision(): number {
    return "data" in this.view && this.view.data !== null ? this.view.data.revision : -1;
  }

  private run(): void {
    const wanted = this.wanted;
    if (wanted === null) return;
    this.loading = true;
    this.again = false;
    void this.load()
      .catch((): ComparisonAnswer => ({ ok: false }))
      .then((answer) => {
        this.loading = false;
        if (wanted === this.wanted) this.take(answer);
        if (wanted !== this.wanted) this.reload();
        else if (
          this.again ||
          (this.view.status === "ready" && this.told > this.view.data.revision)
        ) {
          this.reload(RELOAD_DELAY_MS);
        }
      });
  }

  private take(answer: ComparisonAnswer): void {
    if (!answer.ok) {
      this.show({ status: "failed", data: "data" in this.view ? this.view.data : null });
      return;
    }
    const { comparison } = answer;
    // Whatever was shown before goes; the chart itself stays.
    if (comparison?.status === "unavailable") {
      this.show({ status: "unavailable" });
      return;
    }
    // Another dataset was chosen meanwhile: the settings that say so are on their way.
    if (comparison?.datasetId !== this.wanted) return;
    this.show({ status: "ready", data: comparison });
  }

  private show(view: ComparisonView): void {
    this.view = view;
    for (const listener of this.listeners) listener();
  }
}

/** Refusals: the chart or the session is no longer the caller's, so nothing may stay shown. */
const REFUSED = new Set([401, 403, 404]);

/** One authorized read of the comparison, as the server has it now. */
export async function loadComparison(chartId: string): Promise<ComparisonAnswer> {
  const { status, body } = await getJson(`/api/charts/${encodeURIComponent(chartId)}/comparison`);
  if (REFUSED.has(status)) return { ok: true, comparison: { status: "unavailable" } };
  const parsed = chartComparisonResponseSchema.safeParse(body);
  return status === 200 && parsed.success
    ? { ok: true, comparison: parsed.data.comparison }
    : { ok: false };
}

/** The comparison dataset of an open chart, kept current; `retry` after a failed load. */
export function useComparison(
  socket: Socket | null,
  chartId: string,
  datasetId: string | null,
): { view: ComparisonView; retry: () => void } {
  const store = useMemo(() => new ComparisonStore(() => loadComparison(chartId)), [chartId]);
  useEffect(() => {
    if (socket === null) return;
    const onUpdated = (payload: unknown) => store.onUpdated(payload);
    // The chart was joined again: it is in its room from here on.
    const onJoined = (payload: { chartId?: unknown }) => {
      if (payload.chartId === chartId) store.reload();
    };
    socket.on("comparison:updated", onUpdated);
    socket.on("chart:snapshot", onJoined);
    socket.on("chart:replay", onJoined);
    return () => {
      store.stop();
      socket.off("comparison:updated", onUpdated);
      socket.off("chart:snapshot", onJoined);
      socket.off("chart:replay", onJoined);
    };
  }, [socket, store, chartId]);
  useEffect(() => store.setDataset(datasetId), [store, datasetId]);
  const view = useSyncExternalStore(store.subscribe, store.getView);
  return { view, retry: () => store.reload() };
}
