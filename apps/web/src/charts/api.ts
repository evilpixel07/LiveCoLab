import {
  chartCreatedResponseSchema,
  chartListResponseSchema,
  type ChartSummary,
  type ChartType,
} from "@livecolab/shared";

export type { ChartSummary };

export const CHART_TYPE_LABELS: Record<ChartType, string> = {
  bar: "Bar",
  line: "Line",
  scatter: "Scatter",
  heatmap: "Heatmap",
};

export function chartsPath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/charts`;
}

/** Reads `{charts}` from `GET /api/workspaces/:id/charts`. */
export function parseCharts(body: unknown): ChartSummary[] | null {
  return chartListResponseSchema.safeParse(body).data?.charts ?? null;
}

/** Reads `{chart}` from `POST /api/workspaces/:id/charts`. */
export function parseCreatedChart(body: unknown): ChartSummary | null {
  return chartCreatedResponseSchema.safeParse(body).data?.chart ?? null;
}
