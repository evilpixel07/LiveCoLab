import type { Annotation, AnnotationAnchor } from "@livecolab/shared";
import { hiddenReason, type AnnotationPlaces, type Mark } from "../render/annotations";
import type { ChartData } from "../render/common";

// What the chart editor shows of each annotation (EXP-05, PRD D54): its marker when the chart can
// draw its target, otherwise why not; and its target in words for the Comments list.

export const TARGET_REMOVED = "Target removed";
export const NOT_SHOWN_SETTINGS = "Not shown with the current chart settings";
export const NOT_SHOWN_FILTERS = "Not shown with the current filters";

/** What the chart shows of an annotation: its target in words, and why it has no marker. */
export interface AnnotationState {
  target: string;
  note: string | null;
}

/** An anchor in words when the chart cannot place it. */
export function describeAnchor(
  anchor: AnnotationAnchor,
  axes: AnnotationPlaces["axes"] | null,
): string {
  if (anchor.kind === "point") return "A point";
  if (anchor.kind === "category") return `The category ${String(anchor.value)}`;
  const name = axes?.[anchor.axis].name ?? `the ${anchor.axis} axis`;
  return `${name} from ${String(anchor.from)} to ${String(anchor.to)}`;
}

/**
 * The markers to draw and each annotation's state. Orphaned ones have no marker; resolved ones
 * only when the viewer shows them or has selected one.
 */
export function annotationMarks({
  annotations,
  places,
  data,
  hiddenByFilters,
  selected,
  showResolved,
}: {
  annotations: readonly Annotation[];
  /** Null when the chart is not drawn. */
  places: AnnotationPlaces | null;
  /** The rows drawn and those before any filter; null when the chart is not drawn. */
  data: ChartData | null;
  /** The filters hide every row, so nothing is drawn. */
  hiddenByFilters: boolean;
  selected: string | null;
  showResolved: boolean;
}): { marks: Mark[]; states: Map<string, AnnotationState> } {
  const marks: Mark[] = [];
  const states = new Map<string, AnnotationState>();
  for (const annotation of annotations) {
    const { id, anchor, number, status, orphaned } = annotation;
    if (orphaned) {
      states.set(id, {
        target: describeAnchor(anchor, places?.axes ?? null),
        note: TARGET_REMOVED,
      });
      continue;
    }
    const place = places?.place(anchor) ?? null;
    if (place === null) {
      const filtered =
        hiddenByFilters || (data !== null && hiddenReason(anchor, data) === "filters");
      states.set(id, {
        target: describeAnchor(anchor, places?.axes ?? null),
        note: filtered ? NOT_SHOWN_FILTERS : NOT_SHOWN_SETTINGS,
      });
      continue;
    }
    states.set(id, { target: place.text, note: null });
    const resolved = status === "resolved";
    if (resolved && !showResolved && id !== selected) continue;
    marks.push({ id, number, place, selected: id === selected, resolved });
  }
  return { marks, states };
}
