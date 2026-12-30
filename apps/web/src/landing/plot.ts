import type { Owner } from "../live/liveBars";
import { MOST_VISITS, clampVisits } from "./dataset";
import type { Row } from "./dataset";

// The chapters' charts: drawn as HTML in LandingPage.tsx, moved here, styled in try.css.

export const PEOPLE: Record<Owner, string> = { mira: "Mira", dev: "Dev", ada: "Ada", you: "You" };

/** The one element that LandingPage.tsx puts there. */
export function find<T extends HTMLElement = HTMLElement>(root: ParentNode, selector: string): T {
  const node = root.querySelector<T>(selector);
  if (node === null) throw new Error(`landing page: no ${selector}`);
  return node;
}

export interface Plot {
  columns: readonly HTMLElement[];
  /** Over the bars, with the same edges: cursors and pins go here. */
  layer: HTMLElement;
  show: (index: number, row: Row, by: Owner | null) => void;
  /** The value at a height on the screen. */
  visitsAt: (clientY: number) => number;
}

export function bindPlot(root: HTMLElement): Plot {
  const columns = [...root.querySelectorAll<HTMLElement>(".plot-column")];
  const layer = find(root, ".plot-layer");
  return {
    columns,
    layer,
    show: (index, { visits }, by) => {
      const column = columns[index];
      if (column === undefined) return;
      column.style.setProperty("--visits", String(visits));
      column.dataset.owner = by ?? "";
      find(column, ".plot-value").textContent = String(visits);
    },
    visitsAt: (clientY) => {
      const { top, height } = layer.getBoundingClientRect();
      return clampVisits((1 - (clientY - top) / height) * MOST_VISITS);
    },
  };
}

/** Puts a cursor or pin at a value, `across` the chart from 0 to 1. */
export function placeAt(node: HTMLElement, across: number, visits: number): void {
  // A name beside the last bar would leave the window.
  node.dataset.side = across > 0.7 ? "left" : "right";
  node.style.left = `${(across * 100).toFixed(2)}%`;
  node.style.top = `${((1 - visits / MOST_VISITS) * 100).toFixed(2)}%`;
}
