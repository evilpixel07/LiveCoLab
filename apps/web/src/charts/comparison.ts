import type { ChartType, Comparison, DatasetColumn, FilterCondition } from "@livecolab/shared";
import type { ChartData, ComparisonLayer } from "../render/common";
import { filterRows } from "./filters";

// Comparing with a second dataset (EXP-04): the saved settings, a first choice of fields for a
// new comparison, and the layer the renderers draw.

export const LAYOUT_LABELS = { overlay: "Overlay", "side-by-side": "Side by side" } as const;

/** The comparison in a chart's config, or null; the server has already checked its form. */
export function savedComparison(config: Readonly<Record<string, unknown>>): Comparison | null {
  return (config as { comparison?: Comparison | null }).comparison ?? null;
}

/** A comparison being chosen; null for what still has to be. */
export interface ComparisonDraft {
  datasetId: string;
  join: string | null;
  otherJoin: string | null;
  y: string[];
  category: string | null;
  layout: Comparison["layout"];
}

export function draftOf(saved: Comparison): ComparisonDraft {
  return {
    datasetId: saved.datasetId,
    join: saved.joinColumnId,
    otherJoin: saved.comparisonJoinColumnId,
    y: saved.y,
    category: saved.category ?? null,
    layout: saved.layout,
  };
}

/** The fields that can match `join`: those of the same type. */
export function joinChoices(
  join: DatasetColumn | undefined,
  otherColumns: readonly DatasetColumn[],
): DatasetColumn[] {
  return join === undefined ? [] : otherColumns.filter(({ type }) => type === join.type);
}

const byName = (columns: readonly DatasetColumn[], name: string | undefined) =>
  columns.find((column) => column.name.toLowerCase() === name?.toLowerCase());

/** The field to match `join` with: the one with the same name, or the first that can. */
export function suggestJoin(
  join: DatasetColumn | undefined,
  otherColumns: readonly DatasetColumn[],
): string | null {
  const choices = joinChoices(join, otherColumns);
  return (byName(choices, join?.name) ?? choices[0])?.id ?? null;
}

/**
 * A first choice for comparing the chart with a dataset: its x field matched by name, and the
 * values and y field with the names the chart uses, else the first that fit.
 */
export function suggestDraft(
  type: ChartType,
  encoding: { x: string | null; y: readonly string[]; value: string | null },
  columns: readonly DatasetColumn[],
  other: { datasetId: string; columns: readonly DatasetColumn[] },
): ComparisonDraft {
  const fits = (column: DatasetColumn) => type !== "scatter" || column.type === "number";
  const join = columns.find(({ id }) => id === encoding.x) ?? columns.find(fits);
  const otherJoin = suggestJoin(join, other.columns);
  const numbers = other.columns.filter(
    ({ id, type: kind }) => kind === "number" && id !== otherJoin,
  );
  const named = (ids: readonly (string | null)[], among: readonly DatasetColumn[]) =>
    ids.flatMap((id) => byName(among, columns.find((column) => column.id === id)?.name)?.id ?? []);
  const heatmap = type === "heatmap";
  const values = named(heatmap ? [encoding.value] : encoding.y, numbers);
  const rest = other.columns.filter(({ id }) => id !== otherJoin && !values.includes(id));
  return {
    datasetId: other.datasetId,
    join: join?.id ?? null,
    otherJoin,
    y: values.length > 0 ? values : numbers.slice(0, 1).map(({ id }) => id),
    category: heatmap
      ? (named(encoding.y.slice(0, 1), rest)[0] ??
        rest.find(({ type: kind }) => kind !== "number")?.id ??
        null)
      : null,
    layout: heatmap ? "side-by-side" : "overlay",
  };
}

/** The setting to save for a draft, or what it still needs. */
export function comparisonOf(
  type: ChartType,
  draft: ComparisonDraft,
  columns: readonly DatasetColumn[],
  otherColumns: readonly DatasetColumn[],
): { ok: true; comparison: Comparison } | { ok: false; needs: string } {
  const { datasetId, y, category } = draft;
  const join = columns.find(({ id }) => id === draft.join);
  const otherJoin = joinChoices(join, otherColumns).find(({ id }) => id === draft.otherJoin);
  if (join === undefined || otherJoin === undefined) {
    return { ok: false, needs: "Choose a match field in each dataset. Both need the same type." };
  }
  if (type === "scatter" && join.type !== "number") {
    return { ok: false, needs: "A scatter plot needs number fields to match on." };
  }
  const heatmap = type === "heatmap";
  const numbers = y.filter((id) =>
    otherColumns.some((column) => column.id === id && column.type === "number"),
  );
  if (numbers.length === 0 || (heatmap && numbers.length > 1)) {
    return {
      ok: false,
      needs: heatmap ? "Choose a number field for the values." : "Choose at least one value field.",
    };
  }
  if (heatmap && !otherColumns.some(({ id }) => id === category)) {
    return { ok: false, needs: "Choose a y field for the comparison heatmap." };
  }
  return {
    ok: true,
    comparison: {
      datasetId,
      joinColumnId: join.id,
      comparisonJoinColumnId: otherJoin.id,
      y: numbers,
      layout: heatmap ? "side-by-side" : draft.layout,
      ...(heatmap ? { category } : {}),
    },
  };
}

/** The names of the two datasets, told apart when they are the same. */
export function comparisonNames(own: string, other: string): readonly [string, string] {
  return [own, own === other ? `${other} (comparison)` : other];
}

/**
 * The layer to draw, or why the saved fields no longer fit: either dataset's columns may have
 * changed since, or the chart's type.
 */
export function comparisonLayer(
  type: ChartType,
  saved: Comparison,
  own: { name: string; columns: readonly DatasetColumn[] },
  other: { name: string } & Pick<ChartData, "columns" | "rows">,
): { ok: true; layer: ComparisonLayer } | { ok: false; needs: string } {
  const checked = comparisonOf(type, draftOf(saved), own.columns, other.columns);
  if (!checked.ok) return checked;
  const { joinColumnId, comparisonJoinColumnId, y, category, layout } = checked.comparison;
  const find = (columns: readonly DatasetColumn[], id: string | null | undefined) =>
    columns.find((column) => column.id === id);
  const join = find(own.columns, joinColumnId);
  const otherJoin = find(other.columns, comparisonJoinColumnId);
  if (join === undefined || otherJoin === undefined) return { ok: false, needs: "" };
  return {
    ok: true,
    layer: {
      names: comparisonNames(own.name, other.name),
      layout,
      join,
      otherJoin,
      y: y.flatMap((id) => find(other.columns, id) ?? []),
      category: find(other.columns, category),
      rows: other.rows,
    },
  };
}

/** The layer after the chart's filters: those on the match field narrow it too (D51). */
export function filterLayer(
  layer: ComparisonLayer,
  otherColumns: readonly DatasetColumn[],
  filters: readonly FilterCondition[],
): ComparisonLayer {
  const { join, otherJoin, rows } = layer;
  const onMatch = filters
    .filter(({ columnId }) => columnId === join.id)
    .map((filter) => ({ ...filter, columnId: otherJoin.id }));
  return { ...layer, rows: filterRows({ columns: otherColumns, rows }, onMatch) };
}
