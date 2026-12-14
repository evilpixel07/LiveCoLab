import type { ChartType } from "@livecolab/shared";
import { renderBarLine, type BarLineOption } from "./barLine";
import type { ChartData, ChartTheme, RenderResult } from "./common";
import {
  renderHeatmap,
  renderScatter,
  type HeatmapOption,
  type ScatterOption,
} from "./scatterHeatmap";

export type ChartOption = BarLineOption | ScatterOption | HeatmapOption;

/** The option for any chart type, or the mappings it still needs. */
export function renderChart(
  type: ChartType,
  config: unknown,
  data: ChartData,
  theme: ChartTheme,
  options: { animation: boolean },
): RenderResult<ChartOption> {
  switch (type) {
    case "bar":
    case "line":
      return renderBarLine(type, config, data, theme, options);
    case "scatter":
      return renderScatter(config, data, theme, options);
    case "heatmap":
      return renderHeatmap(config, data, theme, options);
  }
}
