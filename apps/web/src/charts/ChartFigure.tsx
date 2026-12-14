import { BarChart, HeatmapChart, LineChart, ScatterChart } from "echarts/charts";
import { GridComponent, LegendComponent, VisualMapContinuousComponent } from "echarts/components";
import { init, use, type ECharts } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import type { ChartOption } from "../render/chart";
import { SERIES_COLORS, type ChartTheme } from "../render/common";

// Only the parts these charts use, drawn on a canvas. ECharts sets sizes through the style
// object, never a style attribute, so the strict CSP (no inline styles, no eval) holds.
use([
  BarChart,
  LineChart,
  ScatterChart,
  HeatmapChart,
  GridComponent,
  LegendComponent,
  VisualMapContinuousComponent,
  CanvasRenderer,
]);

function token(style: CSSStyleDeclaration, name: string): string {
  return style.getPropertyValue(name).trim();
}

/**
 * A CSS color as `#rrggbb`, the form the heatmap scale mixes. The production build shortens
 * six-digit hex colors to three digits where it can, so tokens are normalized through a
 * canvas fill style.
 */
function hexColor(color: string): string {
  // A fresh context each time, so a token the canvas cannot read never keeps an earlier color.
  const context = document.createElement("canvas").getContext("2d");
  if (context === null) return color;
  context.fillStyle = color;
  return String(context.fillStyle);
}

/** The chart colors and font from the design tokens, so colors stay in the token file. */
export function readChartTheme(element: Element = document.documentElement): ChartTheme {
  const style = getComputedStyle(element);
  const color = (name: string) => hexColor(token(style, name));
  return {
    palette: SERIES_COLORS.map((name) => color(`--color-series-${name}`)),
    text: color("--color-text-muted"),
    gridline: color("--color-border"),
    surface: color("--color-surface"),
    font: token(style, "--font-sans"),
  };
}

/**
 * Draws an ECharts option. The container is an image to assistive technology, named by
 * `label`; the data table next to it lists every value.
 */
export function ChartFigure({ option, label }: { option: ChartOption; label: string }) {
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
    chart.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div ref={container} className="chart-canvas" role="img" aria-label={label} />;
}
