import {
  versionCreatedPayloadSchema,
  versionListResponseSchema,
  versionPreviewResponseSchema,
  versionSavedResponseSchema,
  type VersionEntry,
  type VersionPreview,
  type VersionSummary,
} from "@livecolab/shared";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Socket } from "socket.io-client";
import { getJson, postJson, serverMessage } from "../lib/api";

// A chart's version history (COL-03): its list, kept current for everyone on the chart, and the
// preview of one version, which only this viewer sees.

export type VersionsAnswer = { ok: true; versions: VersionEntry[] } | { ok: false };

export interface VersionsView {
  status: "loading" | "failed" | "ready";
  /** Newest first, without gaps. */
  versions: readonly VersionEntry[];
  /** There are older versions than the ones listed. */
  more: boolean;
  /** Older ones are loading, or could not be loaded. */
  older: "idle" | "loading" | "failed";
}

/**
 * The newest page put on top of what is listed. Versions never change and their numbers have no
 * gaps, so pages that touch are one list; after a longer absence the list starts over.
 */
export function mergeNewest(
  known: readonly VersionEntry[],
  page: readonly VersionEntry[],
): readonly VersionEntry[] {
  const oldest = page.at(-1)?.number;
  const newest = known[0]?.number;
  if (oldest === undefined) return known;
  if (newest === undefined || oldest > newest + 1) return page;
  // A version saved after the page was read may be listed already.
  const above = known.filter(({ number }) => number > (page[0]?.number ?? 0));
  return [...above, ...page, ...known.filter(({ number }) => number < oldest)];
}

export class VersionStore {
  private view: VersionsView = { status: "loading", versions: [], more: false, older: "idle" };
  private loading = false;
  private again = false;
  private stopped = false;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly load: (before?: number) => Promise<VersionsAnswer>) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getView = (): VersionsView => this.view;

  /** Loads the newest versions now, or once more after the load that runs. */
  reload(): void {
    this.stopped = false;
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    this.again = false;
    void this.read().then((answer) => {
      this.loading = false;
      if (this.stopped) return;
      if (answer.ok) this.list(mergeNewest(this.view.versions, answer.versions));
      else if (this.view.status !== "ready") this.show({ status: "failed" });
      if (this.again) this.reload();
    });
  }

  /** `chart:version_created`: the event names the version; the list has who and what. */
  onCreated(number: number): void {
    if (number > (this.view.versions[0]?.number ?? 0)) this.reload();
  }

  /** A version this viewer just saved, as the server answered. */
  add(version: VersionEntry): void {
    const newest = this.view.versions[0]?.number ?? 0;
    if (version.number === newest + 1) this.list([version, ...this.view.versions]);
    else this.onCreated(version.number);
  }

  loadOlder(): void {
    const before = this.view.versions.at(-1)?.number;
    if (before === undefined || !this.view.more || this.view.older === "loading") return;
    this.show({ older: "loading" });
    void this.read(before).then((answer) => {
      if (this.stopped) return;
      const { versions } = this.view;
      if (!answer.ok) this.show({ older: "failed" });
      // Unless the list started over meanwhile.
      else if (versions.at(-1)?.number === before) this.list([...versions, ...answer.versions]);
      else this.show({ older: "idle" });
    });
  }

  /** Ignores loads that are still running, as when the chart is closed. */
  stop(): void {
    this.stopped = true;
  }

  private read(before?: number): Promise<VersionsAnswer> {
    return this.load(before).catch((): VersionsAnswer => ({ ok: false }));
  }

  private list(versions: readonly VersionEntry[]): void {
    const more = (versions.at(-1)?.number ?? 1) > 1;
    this.show({ status: "ready", versions, more, older: "idle" });
  }

  private show(change: Partial<VersionsView>): void {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }
}

/** Refusals: the chart or the session is no longer the caller's, so nothing may stay shown. */
const REFUSED = new Set([401, 403, 404]);

const versionsPath = (chartId: string) => `/api/charts/${encodeURIComponent(chartId)}/versions`;

export async function loadVersions(chartId: string, before?: number): Promise<VersionsAnswer> {
  const query = before === undefined ? "" : `?before=${before}`;
  const { status, body } = await getJson(`${versionsPath(chartId)}${query}`);
  const parsed = versionListResponseSchema.safeParse(body);
  return status === 200 && parsed.success
    ? { ok: true, versions: parsed.data.versions }
    : { ok: false };
}

const SAVE_FAILED = "The version could not be saved. Check your connection and try again.";

/** The open chart's versions, kept current; `save` gives the message to show, or null. */
export function useVersions(socket: Socket | null, chartId: string) {
  const store = useMemo(
    () => new VersionStore((before) => loadVersions(chartId, before)),
    [chartId],
  );
  useEffect(() => {
    if (socket === null) return;
    const onCreated = (payload: unknown) => {
      const parsed = versionCreatedPayloadSchema.safeParse(payload);
      if (parsed.success && parsed.data.chartId === chartId) store.onCreated(parsed.data.version);
    };
    // The chart was joined (again): it is in its room from here on.
    const onJoined = (payload: { chartId?: unknown }) => {
      if (payload.chartId === chartId) store.reload();
    };
    socket.on("chart:version_created", onCreated);
    socket.on("chart:snapshot", onJoined);
    socket.on("chart:replay", onJoined);
    return () => {
      store.stop();
      socket.off("chart:version_created", onCreated);
      socket.off("chart:snapshot", onJoined);
      socket.off("chart:replay", onJoined);
    };
  }, [socket, store, chartId]);
  const view = useSyncExternalStore(store.subscribe, store.getView);
  const save = async (label: string): Promise<string | null> => {
    try {
      const { status, body } = await postJson(versionsPath(chartId), { label });
      const parsed = versionSavedResponseSchema.safeParse(body);
      if (status === 201 && parsed.success) {
        store.add(parsed.data.version);
        return null;
      }
      return status === 403
        ? "You can no longer edit this chart."
        : serverMessage(body, SAVE_FAILED);
    } catch {
      return SAVE_FAILED;
    }
  };
  return { view, save, reload: () => store.reload(), loadOlder: () => store.loadOlder() };
}

/** What a preview shows: nothing of it is shared, and a version never changes once loaded. */
export type PreviewState =
  | { status: "loading" | "failed" | "gone"; chartId: string; number: number }
  | { status: "ready"; chartId: string; number: number; data: VersionPreview };

async function loadPreview(chartId: string, number: number): Promise<PreviewState> {
  const at = { chartId, number };
  try {
    const { status, body } = await getJson(`${versionsPath(chartId)}/${number}`);
    if (REFUSED.has(status)) return { status: "gone", ...at };
    const parsed = versionPreviewResponseSchema.safeParse(body);
    return status === 200 && parsed.success
      ? { status: "ready", ...at, data: parsed.data }
      : { status: "failed", ...at };
  } catch {
    return { status: "failed", ...at };
  }
}

/** The version this viewer is previewing on this chart, or null for the current chart. */
export function usePreview(chartId: string) {
  const [state, setState] = useState<PreviewState | null>(null);
  /** Counts what was asked, so that a slow answer never replaces a later choice. */
  const asked = useRef(0);
  const open = useCallback(
    (number: number) => {
      const turn = ++asked.current;
      setState({ status: "loading", chartId, number });
      void loadPreview(chartId, number).then((next) => {
        if (asked.current === turn) setState(next);
      });
    },
    [chartId],
  );
  const close = useCallback(() => {
    asked.current += 1;
    setState(null);
  }, []);
  return { preview: state?.chartId === chartId ? state : null, open, close };
}

const SETTING_NAMES: Readonly<Record<string, string>> = {
  title: "title",
  type: "chart type",
  "encoding.x": "x field",
  "encoding.y": "y fields",
  "encoding.series": "series",
  "encoding.aggregate": "aggregation",
  "encoding.value": "value field",
  "axes.x.label": "x axis label",
  "axes.y.label": "y axis label",
  colorScheme: "colors",
  "legend.visible": "legend",
  "filters.shared": "filters for everyone",
  comparison: "comparison",
  "bar.stacked": "stacking",
  "heatmap.scale": "color scale",
  "heatmap.midpoint": "color midpoint",
};

/** Settings named in a summary before the rest are counted. */
const NAMED_SETTINGS = 3;

const numbers = new Intl.NumberFormat();
const counted = (count: number, one: string, many: string) =>
  `${numbers.format(count)} ${count === 1 ? one : many}`;

export function listText(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1) ?? ""}`;
}

const DATA_TEXT = {
  import: "New data was imported",
  refresh: "The data was refreshed",
  switch: "The chart switched to another dataset",
} as const;

/** What changed since the version before, in one or more short sentences. */
export function summaryText(summary: VersionSummary): string {
  if (summary.start === "created") return "The chart as it was created.";
  if (summary.start === "existing") return "The chart when its history began.";
  const parts: string[] = [];
  if (summary.data !== null) parts.push(DATA_TEXT[summary.data]);
  const settings = summary.settings.map((path) => SETTING_NAMES[path] ?? "other settings");
  if (settings.length > 0) {
    const rest = settings.length - NAMED_SETTINGS;
    const named = settings.slice(0, NAMED_SETTINGS);
    parts.push(
      `Changed ${listText(rest > 0 ? [...named, counted(rest, "more setting", "more settings")] : named)}`,
    );
  }
  if (summary.steps) parts.push("Changed the dataset’s steps");
  const rows = [
    ...(summary.cellsChanged > 0
      ? [`${counted(summary.cellsChanged, "cell", "cells")} edited`]
      : []),
    ...(summary.rowsAdded > 0 ? [`${counted(summary.rowsAdded, "row", "rows")} added`] : []),
    ...(summary.rowsRemoved > 0 ? [`${counted(summary.rowsRemoved, "row", "rows")} removed`] : []),
  ];
  if (rows.length > 0) parts.push(listText(rows));
  return parts.length === 0 ? "No changes since the version before." : `${parts.join(". ")}.`;
}

const personName = ({ name }: { name: string | null }) => name ?? "Someone who left";

/** Who the list names for a version: who saved it, and who made its changes. */
export function peopleText({ savedBy, authors, summary }: VersionEntry): string | null {
  const names = authors.map(personName);
  if (savedBy !== null) {
    const others = authors.filter(({ id }) => id !== savedBy.id).map(personName);
    const saved = `Saved by ${personName(savedBy)}`;
    return others.length === 0 ? saved : `${saved}, with changes by ${listText(others)}`;
  }
  if (names.length === 0) return null;
  return `${summary.start === "created" ? "Created" : "Changes"} by ${listText(names)}`;
}

export const KIND_LABELS = {
  auto: "Automatic",
  named: "Named",
  forced: "Before new data",
  restore: "Restored",
} as const satisfies Record<VersionEntry["kind"], string>;

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export const versionTime = (iso: string) => TIME_FORMAT.format(new Date(iso));
