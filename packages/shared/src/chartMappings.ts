import { z } from "zod";
import type { ChartType } from "./charts.js";
import type { DatasetColumn } from "./realtime.js";

/**
 * A chart setting that names a column the chart's dataset cannot serve: the column is gone
 * (`missing`), or it is not a number where the chart needs one (`type`). Such a mapping has to be
 * redone; until then the renderer and inspector treat it as unset (D40).
 */
export const mappingIssueSchema = z.object({
  /** `encoding.x`, `encoding.y`, `encoding.series`, `encoding.value`, `filters.shared`, or `comparison.joinColumnId`. */
  field: z.string(),
  columnId: z.string(),
  reason: z.enum(["missing", "type"]),
});
export type MappingIssue = z.infer<typeof mappingIssueSchema>;

/** The encoding fields that need a number column, per chart type (as the renderers require). */
const NUMERIC_FIELDS: Record<ChartType, readonly string[]> = {
  bar: ["y"],
  line: ["y"],
  scatter: ["x", "y"],
  heatmap: ["value"],
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function columnIds(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/** Every mapping of `config` that `columns` cannot serve, in field order. */
export function mappingIssues(
  type: ChartType,
  config: Readonly<Record<string, unknown>>,
  columns: readonly DatasetColumn[],
): MappingIssue[] {
  const byId = new Map(columns.map((column) => [column.id, column]));
  const issues: MappingIssue[] = [];
  const check = (field: string, ids: string[], numeric: boolean) => {
    for (const columnId of ids) {
      const column = byId.get(columnId);
      if (column === undefined) issues.push({ field, columnId, reason: "missing" });
      else if (numeric && column.type !== "number")
        issues.push({ field, columnId, reason: "type" });
    }
  };
  const encoding = isObject(config.encoding) ? config.encoding : {};
  for (const key of ["x", "y", "series", "value"]) {
    check(`encoding.${key}`, columnIds(encoding[key]), NUMERIC_FIELDS[type].includes(key));
  }
  const filters = isObject(config.filters) ? config.filters : {};
  const shared = Array.isArray(filters.shared) ? filters.shared : [];
  check(
    "filters.shared",
    shared.flatMap((filter) => (isObject(filter) ? columnIds(filter.columnId) : [])),
    false,
  );
  const comparison = isObject(config.comparison) ? config.comparison : {};
  check("comparison.joinColumnId", columnIds(comparison.joinColumnId), false);
  return issues;
}

/** The issues in `after` that were not already in `before`: what a change broke. */
export function newMappingIssues(
  before: readonly MappingIssue[],
  after: readonly MappingIssue[],
): MappingIssue[] {
  const key = (issue: MappingIssue) => `${issue.field} ${issue.columnId} ${issue.reason}`;
  const old = new Set(before.map(key));
  return after.filter((issue) => !old.has(key(issue)));
}
