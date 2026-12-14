import { BarChart, LineChart } from "echarts/charts";
import { GridComponent, LegendComponent } from "echarts/components";
import { init, use, type ECharts } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import { SERIES_COLORS, type BarLineOption, type ChartTheme } from "../render/barLine";

// Only the parts these charts use, drawn on a canvas. ECharts sets sizes through the style
// object, never a style attribute, so the strict CSP (no inline styles, no eval) holds.
use([BarChart, LineChart, GridComponent, LegendComponent, CanvasRenderer]);

function token(style: CSSStyleDeclaration, name: string): string {
  return style.getPropertyValue(name).trim();
}

/** The chart colors and font from the design tokens, so colors stay in the token file. */
export function readChartTheme(element: Element = document.documentElement): ChartTheme {
  const style = getComputedStyle(element);
  return {
    palette: SERIES_COLORS.map((name) => token(style, `--color-series-${name}`)),
    text: token(style, "--color-text-muted"),
    gridline: token(style, "--color-border"),
    font: token(style, "--font-sans"),
  };
}

/**
 * Draws an ECharts option. The container is an image to assistive technology, named by
 * `label`; the data table next to it lists every value.
 */
export function ChartFigure({ option, label }: { option: BarLineOption; label: string }) {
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
