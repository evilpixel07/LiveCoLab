import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataGrid } from "./DataGrid";
import type { ChartState } from "./store";

const MONTH = "00000000-0000-4000-8000-000000000001";
const VISITS = "00000000-0000-4000-8000-000000000002";

function chart(overrides: Partial<ChartState> = {}): ChartState {
  return {
    workspaceId: "w",
    title: "Visits",
    type: "bar",
    config: {},
    datasetId: "d",
    datasetName: "Sample data",
    datasetReadOnly: false,
    datasetSource: null,
    columns: [
      { id: MONTH, name: "Month", type: "string" },
      { id: VISITS, name: "Visits", type: "number" },
    ],
    rows: [
      { id: "r1", data: { [MONTH]: "March", [VISITS]: 170 } },
      { id: "r2", data: { [MONTH]: null, [VISITS]: 155 } },
    ],
    rawRows: "loaded",
    pipeline: [],
    output: null,
    ...overrides,
  };
}

function grid(state: ChartState, editable = true) {
  return renderToStaticMarkup(<DataGrid chart={state} editable={editable} onEdit={() => null} />);
}

/** Every button and input of the grid (not the closed delete confirmation after it). */
function controls(html: string): string[] {
  return html.split("<dialog")[0]?.match(/<(button|input)\b[^>]*>/g) ?? [];
}

describe("data grid", () => {
  it("offers Add row and, per row, insert-after and delete actions named by the row", () => {
    const html = grid(chart());
    expect(html).toContain("Add row");
    expect(html).toContain('aria-label="Insert a row after March"');
    expect(html).toContain('aria-label="Delete March"');
    // A row without a name is named by its place.
    expect(html).toContain('aria-label="Delete row 2"');
    expect(html).toContain('aria-label="Visits, row 2"');
    for (const control of controls(html)) expect(control).not.toContain("disabled");
  });

  it("shows a long dataset a page at a time, and a short one whole", () => {
    const rows = Array.from({ length: 250 }, (_, index) => ({
      id: `r${index}`,
      data: { [MONTH]: null, [VISITS]: index },
    }));
    const html = grid(chart({ rows }));
    expect(html.match(/aria-label="Delete row /g)).toHaveLength(100);
    expect(html).toContain('aria-label="Delete row 100"');
    expect(html).toContain("Rows 1–100 of 250");
    expect(grid(chart())).not.toContain("Next data rows");
  });

  it("scrolls in its own keyboard-reachable region", () => {
    expect(grid(chart())).toMatch(
      /<div class="data-grid-scroll" tabindex="0" role="region" aria-label="Sample data rows">/,
    );
  });

  it("disables every control of a read-only dataset and says why", () => {
    const html = grid(chart({ datasetReadOnly: true }));
    expect(html).toContain("comes from a public source, so its data can’t be edited here.");
    expect(controls(html).length).toBeGreaterThan(4);
    for (const control of controls(html)) expect(control).toContain('disabled=""');
  });

  it("disables every control for view-only users", () => {
    for (const control of controls(grid(chart(), false))) expect(control).toContain('disabled=""');
  });

  it("says so when there are no rows", () => {
    expect(grid(chart({ rows: [] }))).toContain("No rows yet. Add one.");
  });
});
