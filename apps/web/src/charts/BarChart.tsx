import { BarChart as BarSeries } from "echarts/charts";
import { GridComponent } from "echarts/components";
import { init, use, type ComposeOption, type ECharts } from "echarts/core";
import type { BarSeriesOption } from "echarts/charts";
import type { GridComponentOption } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";

// Only the parts this chart uses, drawn on a canvas. ECharts sets sizes through the style
// object, never a style attribute, so the strict CSP (no inline styles, no eval) holds.
use([BarSeries, GridComponent, CanvasRenderer]);

type Option = ComposeOption<BarSeriesOption | GridComponentOption>;

export interface BarChartProps {
  categories: readonly string[];
  values: readonly (number | null)[];
  seriesName: string;
  xLabel: string;
  yLabel: string;
  /** A series color name from the design tokens, such as `indigo`. */
  color: string;
}

/** Reads a design token from the chart's container, so colors stay in the token file. */
function token(element: Element, name: string): string {
  return getComputedStyle(element).getPropertyValue(name).trim();
}

/**
 * A bar chart of one series. The container is an image to assistive technology, named after
 * the data; the editable table next to it lists every value.
 */
export function BarChart({ categories, values, seriesName, xLabel, yLabel, color }: BarChartProps) {
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);

  useEffect(() => {
    const element = container.current;
    if (element === null) return;
    const instance = init(element, undefined, { renderer: "canvas" });
    chart.current = instance;
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(element);
    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const element = container.current;
    if (element === null || chart.current === null) return;
    const text = token(element, "--color-text-muted");
    const gridline = token(element, "--color-border");
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const option: Option = {
      animation: !reducedMotion,
      textStyle: { fontFamily: token(element, "--font-sans"), color: text },
      grid: { left: 64, right: 16, top: 24, bottom: 56 },
      xAxis: {
        type: "category",
        data: [...categories],
        name: xLabel,
        nameLocation: "middle",
        nameGap: 32,
        axisLine: { lineStyle: { color: gridline } },
        axisLabel: { color: text },
      },
      yAxis: {
        type: "value",
        name: yLabel,
        nameLocation: "middle",
        nameGap: 48,
        splitLine: { lineStyle: { color: gridline } },
        axisLabel: { color: text },
      },
      series: [
        {
          type: "bar",
          name: seriesName,
          data: [...values],
          itemStyle: { color: token(element, `--color-series-${color}`) },
        },
      ],
    };
    chart.current.setOption(option, { notMerge: true });
  }, [categories, values, seriesName, xLabel, yLabel, color]);

  return (
    <div
      ref={container}
      className="chart-canvas"
      role="img"
      aria-label={`Bar chart of ${seriesName} by ${xLabel}`}
    />
  );
}
