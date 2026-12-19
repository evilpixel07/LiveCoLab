import { CHART_TYPES, isValidChartConfig, type ChartType } from "@livecolab/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfigurePanel } from "./ConfigurePanel";
import { CONFIGURE_FIELDS, configValues, type ConfigureField } from "./configure";
import type { ChartState } from "./store";

const MONTH = "00000000-0000-4000-8000-000000000001";
const VISITS = "00000000-0000-4000-8000-000000000002";

/** The config path and a valid value each field sets. */
const FIELD_SETTINGS: Record<ConfigureField, [string, unknown]> = {
  x: ["encoding.x", MONTH],
  y: ["encoding.y", [VISITS]],
  category: ["encoding.y", [MONTH]],
  value: ["encoding.value", VISITS],
  series: ["encoding.series", MONTH],
  aggregate: ["encoding.aggregate", "sum"],
  xLabel: ["axes.x.label", "Month"],
  yLabel: ["axes.y.label", "Visits"],
  colorScheme: ["colorScheme", "teal"],
  legend: ["legend.visible", false],
  stacked: ["bar.stacked", true],
  scale: ["heatmap.scale", "diverging"],
  midpoint: ["heatmap.midpoint", 50],
};

const LABELS: Record<ConfigureField, string> = {
  x: "X field",
  y: "Y fields",
  category: "Y field<",
  value: "Value field",
  series: "Series",
  aggregate: "Aggregation",
  xLabel: "X axis label",
  yLabel: "Y axis label",
  colorScheme: "Color scheme",
  legend: "Show legend",
  stacked: "Stack bars",
  scale: "Color scale",
  midpoint: "Midpoint",
};

function withPath(path: string, value: unknown): Record<string, unknown> {
  const keys = path.split(".");
  const config: Record<string, unknown> = {};
  let node = config;
  keys.slice(0, -1).forEach((key) => {
    const child: Record<string, unknown> = {};
    node[key] = child;
    node = child;
  });
  node[keys.at(-1) ?? ""] = value;
  return config;
}

function chart(type: ChartType, config: Record<string, unknown> = {}): ChartState {
  return {
    workspaceId: "w",
    title: "Visits",
    type,
    config,
    datasetId: "d",
    datasetName: "Sample data",
    datasetReadOnly: false,
    datasetSource: null,
    columns: [
      { id: MONTH, name: "Month", type: "string" },
      { id: VISITS, name: "Visits", type: "number" },
    ],
    rows: [],
    rawRows: "loaded",
    pipeline: [],
    output: null,
  };
}

function panel(
  state: ChartState,
  options: { editable?: boolean; viewOnly?: boolean; missing?: ("numericX" | "value")[] } = {},
) {
  return renderToStaticMarkup(
    <ConfigurePanel
      chart={state}
      columns={state.columns}
      missing={options.missing ?? []}
      editable={options.editable ?? true}
      viewOnly={options.viewOnly ?? false}
      onEdit={() => null}
    />,
  );
}

const ALL_FIELDS = Object.keys(LABELS) as ConfigureField[];

describe("Configure inspector", () => {
  it.each(CHART_TYPES)("offers only settings a %s chart's config accepts", (type) => {
    for (const field of Object.values(CONFIGURE_FIELDS[type]).flat()) {
      const [path, value] = FIELD_SETTINGS[field];
      expect(isValidChartConfig(type, withPath(path, value)), `${type} ${field}`).toBe(true);
    }
  });

  it("covers every setting each type's config has, except a heatmap legend it never draws", () => {
    for (const type of CHART_TYPES) {
      const shown = Object.values(CONFIGURE_FIELDS[type]).flat();
      const accepted = ALL_FIELDS.filter((field) => {
        const [path, value] = FIELD_SETTINGS[field];
        return isValidChartConfig(type, withPath(path, value));
      });
      const notShown = accepted.filter(
        (field) =>
          !shown.includes(field) &&
          // `category` and `y` both set encoding.y; a type shows one of them.
          !(field === "category" && shown.includes("y")) &&
          !(field === "y" && shown.includes("category")),
      );
      expect(notShown, type).toEqual(type === "heatmap" ? ["legend"] : []);
    }
  });

  it.each(CHART_TYPES)("shows Data, Axes, and Appearance with the %s chart's fields", (type) => {
    const html = panel(
      chart(type, { heatmap: type === "heatmap" ? { scale: "diverging" } : undefined }),
    );
    for (const group of ["Data", "Axes", "Appearance"]) expect(html).toContain(`>${group}</h3>`);
    const shown = Object.values(CONFIGURE_FIELDS[type]).flat();
    for (const field of ALL_FIELDS) {
      expect(html.includes(LABELS[field]), `${type} ${field}`).toBe(shown.includes(field));
    }
  });

  it("shows the midpoint only on a diverging scale", () => {
    expect(panel(chart("heatmap"))).not.toContain("Midpoint");
    expect(panel(chart("heatmap", { heatmap: { scale: "diverging", midpoint: 60 } }))).toContain(
      'value="60"',
    );
  });

  it("shows the current settings", () => {
    const html = panel(
      chart("bar", {
        encoding: { x: MONTH, y: [VISITS], aggregate: "avg" },
        axes: { x: { label: "Months" } },
        colorScheme: "orange",
        bar: { stacked: true },
      }),
    );
    expect(html).toMatch(new RegExp(`<option value="${MONTH}" selected="">Month</option>`));
    expect(html).toContain('<option value="avg" selected="">Average</option>');
    expect(html).toContain('<option value="orange" selected="">Orange</option>');
    expect(html).toContain('value="Months"');
    expect(html).toMatch(/<input type="checkbox" checked=""\/>Visits/);
    expect(html).toMatch(/<input type="checkbox" checked=""\/>Stack bars/);
  });

  it("asks for a missing mapping next to its field", () => {
    const html = panel(chart("scatter", { encoding: { x: MONTH, y: [VISITS] } }), {
      missing: ["numericX"],
    });
    expect(html).toContain("Choose a numeric x field to draw this chart.");
    expect(html).toContain('aria-invalid="true"');
    // Text columns cannot be added as y fields.
    expect(html).toMatch(/<input type="checkbox" disabled=""\/>Month \(text\)/);
    expect(panel(chart("heatmap"), { missing: ["value"] })).toContain(
      "Choose a numeric value field to draw this chart.",
    );
  });

  it("disables every control for view-only users and says so", () => {
    const html = panel(chart("bar", { encoding: { x: MONTH, y: [VISITS] } }), {
      editable: false,
      viewOnly: true,
    });
    expect(html).toContain("View only");
    const controls = html.match(/<(select|input)\b[^>]*>/g) ?? [];
    expect(controls.length).toBeGreaterThan(5);
    for (const control of controls) expect(control).toContain('disabled=""');
  });

  it("reads defaults for settings the config lacks", () => {
    expect(configValues({})).toEqual({
      x: null,
      y: [],
      series: null,
      value: null,
      aggregate: "none",
      xLabel: "",
      yLabel: "",
      colorScheme: "default",
      legend: true,
      stacked: false,
      scale: "sequential",
      midpoint: null,
    });
  });
});
