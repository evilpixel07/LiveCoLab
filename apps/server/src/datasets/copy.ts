import { randomUUID } from "node:crypto";
import type { PipelineStep } from "@livecolab/shared";

/**
 * A pipeline for a copied dataset: every step and aggregate gets a fresh ID, and every column it
 * names becomes the copy's column. `columnIds` maps the dataset's own columns; those a step
 * creates are named by the step's or aggregate's ID, so they are mapped here. Formulas name
 * columns by name, which the copy keeps.
 */
export function copyPipeline(
  steps: readonly PipelineStep[],
  columnIds: ReadonlyMap<string, string>,
): PipelineStep[] {
  const ids = new Map(columnIds);
  for (const step of steps) {
    ids.set(step.id, randomUUID());
    if (step.type === "groupBy") for (const { id } of step.aggregates) ids.set(id, randomUUID());
  }
  // A column that no longer exists stays unknown, and the step reports it as in the original.
  const idOf = (id: string) => ids.get(id) ?? id;
  return steps.map((step): PipelineStep => {
    const id = idOf(step.id);
    switch (step.type) {
      case "filter":
        return {
          ...step,
          id,
          condition: { ...step.condition, columnId: idOf(step.condition.columnId) },
        };
      case "sort":
        return {
          ...step,
          id,
          keys: step.keys.map((key) => ({ ...key, columnId: idOf(key.columnId) })),
        };
      case "rename":
      case "cast":
      case "dateBucket":
        return { ...step, id, columnId: idOf(step.columnId) };
      case "computed":
        return { ...step, id };
      case "groupBy":
        return {
          ...step,
          id,
          by: step.by.map(idOf),
          aggregates: step.aggregates.map((aggregate) => ({
            ...aggregate,
            id: idOf(aggregate.id),
            ...(aggregate.columnId === undefined ? {} : { columnId: idOf(aggregate.columnId) }),
          })),
        };
    }
  });
}
