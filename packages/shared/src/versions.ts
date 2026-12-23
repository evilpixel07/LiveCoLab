// Version history (COL-03, ARCHITECTURE.md section 12, PRD D58): checkpoints of a chart's settings
// and exact data, numbered from 1 per chart.

/**
 * `auto`: after a pause or many changes, and the chart's first version; `named`: saved by an
 * editor; `forced`: before its data is replaced or switched, or a restore; `restore`: the result
 * of a restore.
 */
export const VERSION_KINDS = ["auto", "named", "forced", "restore"] as const;
export type VersionKind = (typeof VERSION_KINDS)[number];

/** What changed since the version before. */
export interface VersionSummary {
  /**
   * Set on a chart's first version: its state when it was `created`, or the state an `existing`
   * chart had when version history first recorded it.
   */
  start: "created" | "existing" | null;
  /** Settings whose value differs: `title`, `type`, or a config path such as `encoding.x`. */
  settings: string[];
  /** The data was replaced by an `import` or `refresh`, or the chart moved to another dataset. */
  data: "import" | "refresh" | "switch" | null;
  /** The dataset's transformation steps differ. */
  steps: boolean;
  cellsChanged: number;
  rowsAdded: number;
  rowsRemoved: number;
}

/** `chart:version_created`, to the chart's room after commit. */
export interface VersionCreatedPayload {
  chartId: string;
  version: number;
  kind: VersionKind;
  label: string | null;
}
