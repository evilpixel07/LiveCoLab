import type { Owner } from "../live/liveBars";
import { SAMPLE_ROWS } from "./sample";

// The four rows that every chapter of the landing page works on. They live in the page only:
// nothing is stored or sent.

/** The top of the charts. */
export const MOST_VISITS = 200;

export interface Row {
  month: string;
  visits: number;
}

export interface Change extends Row {
  index: number;
  /** Nobody when the sample data comes back. */
  by: Owner | null;
}

export interface Dataset {
  rows: () => readonly Row[];
  set: (index: number, visits: number, by: Owner) => void;
  reset: () => void;
  onChange: (listener: (change: Change) => void) => void;
}

export const clampVisits = (visits: number): number =>
  Math.min(Math.max(Math.round(visits), 0), MOST_VISITS);

export function createDataset(): Dataset {
  const rows: Row[] = SAMPLE_ROWS.map((row) => ({ ...row }));
  const listeners: ((change: Change) => void)[] = [];
  const put = (index: number, visits: number, by: Owner | null) => {
    const row = rows[index];
    if (row === undefined || row.visits === visits) return;
    row.visits = visits;
    for (const listener of listeners) listener({ ...row, index, by });
  };
  return {
    rows: () => rows,
    set: (index, visits, by) => put(index, clampVisits(visits), by),
    reset: () => {
      for (const [index, { visits }] of SAMPLE_ROWS.entries()) put(index, visits, null);
    },
    onChange: (listener) => {
      listeners.push(listener);
    },
  };
}

/** The first of the months with the most visits. */
export function topIndex(rows: readonly Row[]): number {
  return rows.reduce(
    (top, row, index) => (row.visits > (rows[top]?.visits ?? -1) ? index : top),
    0,
  );
}

/** Mira's comment, which stays true whatever the visitor does to the data. */
export const topComment = (rows: readonly Row[]): string =>
  `${rows[topIndex(rows)]?.month ?? ""} had the most visits.`;

/** Dev's scripted answer to a comment on a month. */
export function devReply(rows: readonly Row[], index: number): string {
  const row = rows[index];
  const top = rows[topIndex(rows)];
  if (row === undefined || top === undefined) return "";
  const behind = top.visits - row.visits;
  if (behind === 0) return `Seen it. Nothing beats ${row.month} at ${row.visits}.`;
  return `Seen it. ${row.month} is ${behind} behind ${top.month}.`;
}
