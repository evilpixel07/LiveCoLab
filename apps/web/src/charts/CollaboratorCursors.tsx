import { useEffect, useReducer, useSyncExternalStore } from "react";
import type { ChartPoint, PresenceStore } from "./presenceStore";

/**
 * The other people's cursors over a chart (AC-COL-01-2): an arrow in each person's color with
 * their name, at their pointer's place in the chart's coordinates, so it points at the same data
 * however this viewer zoomed. Drawn above the chart's marks; it never takes the pointer. The
 * header's avatar stack says who is here, so assistive technology skips this layer.
 */
export function CollaboratorCursors({
  store,
  toPixel,
  subscribeView,
}: {
  store: PresenceStore;
  /** Where a point is on this viewer's plot; null when it is not in view. */
  toPixel: (point: ChartPoint) => { x: number; y: number } | null;
  /** Calls back whenever this viewer's chart moved: drawn again, zoomed, or resized. */
  subscribeView: (listener: () => void) => () => void;
}) {
  const cursors = useSyncExternalStore(store.subscribeCursors, store.getCursors);
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => subscribeView(redraw), [subscribeView]);
  return (
    <div className="presence-cursors" aria-hidden="true">
      {cursors.map((cursor) => {
        const at = toPixel(cursor);
        if (at === null) return null;
        return (
          <div
            key={cursor.userId}
            className={`presence-cursor presence-color-${cursor.color}`}
            data-user={cursor.userId}
            style={{ transform: `translate(${at.x}px, ${at.y}px)` }}
          >
            <svg viewBox="0 0 16 20" width="16" height="20" focusable="false">
              <path d="M1 1 L1 16 L5 12.5 L8 19 L10.5 18 L7.5 11.5 L13 11.5 Z" />
            </svg>
            <span className="presence-cursor-name">{cursor.name}</span>
          </div>
        );
      })}
    </div>
  );
}
