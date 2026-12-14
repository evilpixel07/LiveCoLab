import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CHART_CONFIG_SCHEMAS,
  MAX_SHARED_FILTERS,
  MAX_Y_COLUMNS,
  SET_FIELD_SCHEMAS,
  isValidChartConfig,
  switchChartType,
  type SetFieldPath,
} from "./chartConfig.js";
import { CHART_TYPES, type ChartType } from "./charts.js";
import { opSubmitPayloadSchema } from "./operations.js";

const [month, visits, region, sales, otherMonth, otherVisits] = Array.from({ length: 6 }, () =>
  randomUUID(),
) as [string, string, string, string, string, string];
const otherDataset = randomUUID();

const comparison = {
  datasetId: otherDataset,
  joinColumnId: month,
  comparisonJoinColumnId: otherMonth,
  y: [otherVisits],
  layout: "side-by-side",
};

/** A valid value for every allowlisted path; the type makes the list complete. */
const VALID: Record<SetFieldPath, unknown> = {
  title: "Visits by month",
  type: "bar",
  "axes.x.label": "Month",
  "axes.y.label": "",
  "encoding.x": month,
  "encoding.y": [visits],
  "encoding.series": region,
  "encoding.aggregate": "sum",
  "encoding.value": sales,
  colorScheme: "teal",
  "bar.stacked": true,
  "heatmap.scale": "diverging",
  "heatmap.midpoint": 0,
  "legend.visible": false,
  "filters.shared": [
    { columnId: month, op: "in", value: ["January", "March"] },
    { columnId: visits, op: "between", value: [100, 200] },
    { columnId: region, op: "isEmpty" },
  ],
  comparison,
};

/** A value every allowlisted path must reject. */
const INVALID: Record<SetFieldPath, unknown> = {
  title: "",
  type: "pie",
  "axes.x.label": "x".repeat(81),
  "axes.y.label": 5,
  "encoding.x": "Month",
  "encoding.y": [visits, visits],
  "encoding.series": [region],
  "encoding.aggregate": "median",
  "encoding.value": 42,
  colorScheme: "neon",
  "bar.stacked": "yes",
  "heatmap.scale": "rainbow",
  "heatmap.midpoint": Number.POSITIVE_INFINITY,
  "legend.visible": "yes",
  "filters.shared": [{ columnId: month, op: "like", value: "Jan%" }],
  comparison: { ...comparison, layout: "stacked" },
};

/** The paths stored in `charts.config` that each chart type accepts. */
const CONFIG_PATHS: Record<ChartType, SetFieldPath[]> = {
  bar: [
    "axes.x.label",
    "axes.y.label",
    "encoding.x",
    "encoding.y",
    "encoding.series",
    "encoding.aggregate",
    "colorScheme",
    "bar.stacked",
    "legend.visible",
    "filters.shared",
    "comparison",
  ],
  line: [
    "axes.x.label",
    "axes.y.label",
    "encoding.x",
    "encoding.y",
    "encoding.series",
    "encoding.aggregate",
    "colorScheme",
    "legend.visible",
    "filters.shared",
    "comparison",
  ],
  scatter: [
    "axes.x.label",
    "axes.y.label",
    "encoding.x",
    "encoding.y",
    "encoding.series",
    "colorScheme",
    "legend.visible",
    "filters.shared",
    "comparison",
  ],
  heatmap: [
    "axes.x.label",
    "axes.y.label",
    "encoding.x",
    "encoding.y",
    "encoding.aggregate",
    "encoding.value",
    "colorScheme",
    "heatmap.scale",
    "heatmap.midpoint",
    "legend.visible",
    "filters.shared",
    "comparison",
  ],
};

const PATHS = Object.keys(SET_FIELD_SCHEMAS) as SetFieldPath[];
const COLUMN_PATHS: SetFieldPath[] = ["title", "type"];

function withPath(
  config: Record<string, unknown>,
  path: string,
  value: unknown,
): Record<string, unknown> {
  const [key = "", ...rest] = path.split(".");
  const child = config[key];
  const childObject =
    typeof child === "object" && child !== null && !Array.isArray(child)
      ? (child as Record<string, unknown>)
      : {};
  return {
    ...config,
    [key]: rest.length === 0 ? value : withPath(childObject, rest.join("."), value),
  } as Record<string, unknown>;
}

/** A config with every setting `type` accepts, built only through allowlisted paths. */
function fullConfig(type: ChartType): Record<string, unknown> {
  return CONFIG_PATHS[type].reduce<Record<string, unknown>>(
    (config, path) => withPath(config, path, VALID[path]),
    {},
  );
}

function setFieldOp(target: string, value: unknown) {
  return {
    opId: randomUUID(),
    chartId: randomUUID(),
    scope: "chart",
    baseRevision: 0,
    kind: "setField",
    target,
    value,
  };
}

describe("valid configs", () => {
  it.each(CHART_TYPES)("accepts an empty and a complete %s config", (type) => {
    expect(isValidChartConfig(type, {})).toBe(true);
    expect(isValidChartConfig(type, fullConfig(type))).toBe(true);
  });

  it("accepts cleared mappings, no value columns, and no comparison", () => {
    const config = { encoding: { x: null, y: [], series: null }, comparison: null };
    for (const type of ["bar", "line", "scatter"] as const) {
      expect(isValidChartConfig(type, config)).toBe(true);
    }
    expect(isValidChartConfig("heatmap", { encoding: { x: null, y: [], value: null } })).toBe(true);
  });

  it("accepts the config new charts are created with", () => {
    expect(isValidChartConfig("bar", { encoding: { x: month, y: [visits] } })).toBe(true);
  });

  it("accepts every shared filter operator", () => {
    const filters = [
      { columnId: month, op: "eq", value: "March" },
      { columnId: month, op: "neq", value: true },
      { columnId: visits, op: "gt", value: 100 },
      { columnId: visits, op: "gte", value: 100 },
      { columnId: month, op: "lt", value: "2026-03-01" },
      { columnId: visits, op: "lte", value: -1.5 },
      { columnId: visits, op: "between", value: [100, 200] },
      { columnId: month, op: "contains", value: "uar" },
      { columnId: month, op: "in", value: ["January", 2, false] },
      { columnId: month, op: "isEmpty" },
    ];
    expect(isValidChartConfig("bar", { filters: { shared: filters } })).toBe(true);
  });
});

describe("invalid configs", () => {
  const bad: [string, ChartType, unknown][] = [
    ["an unknown setting", "bar", { stacked: true }],
    ["the old column keys", "bar", { xColumnId: month, yColumnIds: [visits] }],
    ["a value field on a bar chart", "bar", { encoding: { value: sales } }],
    ["heatmap settings on a bar chart", "bar", { heatmap: { scale: "sequential" } }],
    ["a value field on a line chart", "line", { encoding: { value: sales } }],
    ["heatmap settings on a line chart", "line", { heatmap: { midpoint: 0 } }],
    ["an aggregation on a scatter plot", "scatter", { encoding: { aggregate: "sum" } }],
    ["a value field on a scatter plot", "scatter", { encoding: { value: sales } }],
    ["heatmap settings on a scatter plot", "scatter", { heatmap: { scale: "diverging" } }],
    ["a series on a heatmap", "heatmap", { encoding: { series: region } }],
    ["two y fields on a heatmap", "heatmap", { encoding: { y: [region, month] } }],
    [
      "an overlay comparison on a heatmap",
      "heatmap",
      { comparison: { ...comparison, layout: "overlay" } },
    ],
    ["a column name instead of an ID", "bar", { encoding: { x: "Month" } }],
    ["the same y field twice", "line", { encoding: { y: [visits, visits] } }],
    [
      "too many y fields",
      "bar",
      { encoding: { y: Array.from({ length: MAX_Y_COLUMNS + 1 }, () => randomUUID()) } },
    ],
    ["an unknown color scheme", "line", { colorScheme: "neon" }],
    ["an axis label over 80 characters", "scatter", { axes: { x: { label: "x".repeat(81) } } }],
    ["an unknown axis setting", "bar", { axes: { z: { label: "Depth" } } }],
    ["a legend that is not on or off", "bar", { legend: { visible: "yes" } }],
    ["a heatmap scale that does not exist", "heatmap", { heatmap: { scale: "rainbow" } }],
    ["a midpoint that is not a number", "heatmap", { heatmap: { midpoint: "0" } }],
    [
      "a filter on an unknown operator",
      "bar",
      { filters: { shared: [{ columnId: month, op: "like", value: "J%" }] } },
    ],
    [
      "a between filter with one bound",
      "bar",
      { filters: { shared: [{ columnId: visits, op: "between", value: [1] }] } },
    ],
    [
      "an in filter with no values",
      "bar",
      { filters: { shared: [{ columnId: month, op: "in", value: [] }] } },
    ],
    [
      "an isEmpty filter with a value",
      "bar",
      { filters: { shared: [{ columnId: month, op: "isEmpty", value: 1 }] } },
    ],
    [
      "a contains filter with no text",
      "bar",
      { filters: { shared: [{ columnId: month, op: "contains", value: "" }] } },
    ],
    [
      "too many shared filters",
      "bar",
      {
        filters: {
          shared: Array.from({ length: MAX_SHARED_FILTERS + 1 }, () => ({
            columnId: month,
            op: "isEmpty",
          })),
        },
      },
    ],
    [
      "a comparison without a join key",
      "line",
      { comparison: { ...comparison, joinColumnId: undefined } },
    ],
    [
      "a comparison dataset that is not an ID",
      "bar",
      { comparison: { ...comparison, datasetId: "sales" } },
    ],
    ["a config that is not an object", "bar", ["encoding"]],
  ];

  it.each(bad)("rejects %s", (_name, type, config) => {
    expect(isValidChartConfig(type, config)).toBe(false);
  });
});

describe("setField allowlist", () => {
  it.each(PATHS)("%s has a value schema that the op:submit payload uses", (path) => {
    expect(SET_FIELD_SCHEMAS[path].safeParse(VALID[path]).success).toBe(true);
    expect(SET_FIELD_SCHEMAS[path].safeParse(INVALID[path]).success).toBe(false);
    expect(opSubmitPayloadSchema.safeParse(setFieldOp(path, VALID[path])).success).toBe(true);
    expect(opSubmitPayloadSchema.safeParse(setFieldOp(path, INVALID[path])).success).toBe(false);
  });

  it("rejects paths outside the allowlist", () => {
    for (const path of ["config", "encoding", "axes.x", "heatmap", "__proto__", "encoding.z"]) {
      expect(opSubmitPayloadSchema.safeParse(setFieldOp(path, null)).success).toBe(false);
    }
  });

  it("allows only the chart types that have a renderer", () => {
    for (const type of ["bar", "line"]) {
      expect(opSubmitPayloadSchema.safeParse(setFieldOp("type", type)).success).toBe(true);
    }
    for (const type of ["scatter", "heatmap"]) {
      expect(opSubmitPayloadSchema.safeParse(setFieldOp("type", type)).success).toBe(false);
    }
  });

  it.each(CHART_TYPES)("lets a %s chart set exactly the config paths it has", (type) => {
    const accepted = PATHS.filter(
      (path) =>
        !COLUMN_PATHS.includes(path) && isValidChartConfig(type, withPath({}, path, VALID[path])),
    );
    expect(accepted).toEqual(CONFIG_PATHS[type]);
  });

  it("stores every config path in at least one chart type", () => {
    const reachable = new Set(CHART_TYPES.flatMap((type) => CONFIG_PATHS[type]));
    expect(PATHS.filter((path) => !reachable.has(path))).toEqual(COLUMN_PATHS);
  });
});

describe("type switch", () => {
  it.each(CHART_TYPES.flatMap((from) => CHART_TYPES.map((to) => [from, to] as const)))(
    "turns a complete %s config into a valid %s config",
    (from, to) => {
      const before = fullConfig(from);
      const after = switchChartType(before, to);
      expect(isValidChartConfig(to, after)).toBe(true);
      expect(before).toEqual(fullConfig(from));
    },
  );

  it("keeps the mappings and settings the new type also has", () => {
    const bar = fullConfig("bar");
    expect(switchChartType(bar, "line")).toEqual(fullConfig("line"));
    expect(switchChartType(bar, "scatter")).toEqual(fullConfig("scatter"));
    expect(switchChartType(fullConfig("line"), "bar")).toEqual({
      ...fullConfig("line"),
      encoding: { x: month, y: [visits], series: region, aggregate: "sum" },
    });
    expect(switchChartType(bar, "line")).not.toHaveProperty("bar");
  });

  it("clears what a heatmap lacks and keeps one y field", () => {
    const bar: Record<string, unknown> = {
      ...fullConfig("bar"),
      encoding: { x: month, y: [visits, sales], series: region, aggregate: "avg" },
      comparison: { ...comparison, layout: "overlay" },
    };
    const heatmap = switchChartType(bar, "heatmap");
    expect(heatmap.encoding).toEqual({ x: month, y: [visits], aggregate: "avg" });
    expect(heatmap.comparison).toEqual({ ...comparison, layout: "side-by-side" });
    expect(heatmap.axes).toEqual(bar.axes);
    expect(heatmap.filters).toEqual(bar.filters);
  });

  it("clears the value field and heatmap scale when leaving a heatmap", () => {
    const heatmap = fullConfig("heatmap");
    const bar = switchChartType(heatmap, "bar");
    expect(bar.encoding).toEqual({ x: month, y: [visits], aggregate: "sum" });
    expect(bar).not.toHaveProperty("heatmap");
    expect(switchChartType(heatmap, "scatter").encoding).toEqual({ x: month, y: [visits] });
  });

  it("leaves mappings in place even when their column may not suit the new type", () => {
    // A text x column stays mapped; the renderer and inspector show it as missing.
    const after = switchChartType({ encoding: { x: month, y: [visits] } }, "scatter");
    expect(after.encoding).toEqual({ x: month, y: [visits] });
  });

  it("gives the same result for the same config, so server and clients agree", () => {
    const config = fullConfig("heatmap");
    expect(switchChartType(config, "line")).toEqual(switchChartType(fullConfig("heatmap"), "line"));
  });

  it("has a schema for each chart type", () => {
    expect(Object.keys(CHART_CONFIG_SCHEMAS).sort()).toEqual([...CHART_TYPES].sort());
  });
});
