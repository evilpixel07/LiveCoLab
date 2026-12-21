import { useId, useState } from "react";
import type { ChartTable, TableCell } from "../render/common";
import { valueText } from "../render/explore";

// "View as table" (EXP-06, D53): what the chart plots, as HTML tables, for keyboard and screen
// reader users and anyone who wants the numbers. Built from the drawing itself, so filters,
// aggregation, and a comparison are the same as in the picture and its tooltips.

/** Rows per page; a long table is read a page at a time. */
export const TABLE_PAGE_SIZE = 100;

const countFormat = new Intl.NumberFormat();

function Cell({ cell }: { cell: TableCell }) {
  if (cell === null) {
    return (
      <>
        <span aria-hidden="true">–</span>
        <span className="visually-hidden">No value</span>
      </>
    );
  }
  return <>{typeof cell === "string" ? cell : valueText({ name: "", ...cell })}</>;
}

function OneTable({ table }: { table: ChartTable }) {
  const captionId = useId();
  const [page, setPage] = useState(0);
  const { caption, columns, rows } = table;
  const pages = Math.max(1, Math.ceil(rows.length / TABLE_PAGE_SIZE));
  // Fewer rows after a filter or an edit: the last page there is.
  const at = Math.min(page, pages - 1);
  const first = at * TABLE_PAGE_SIZE;
  const shown = rows.slice(first, first + TABLE_PAGE_SIZE);
  const turn = (to: number) => {
    if (to >= 0 && to < pages) setPage(to);
  };
  return (
    <div className="chart-table">
      {/* Focusable, so the keyboard can scroll a wide or long table. */}
      <div className="chart-table-scroll" tabIndex={0} role="region" aria-labelledby={captionId}>
        <table className="data-table">
          <caption id={captionId} className="field-label">
            {caption}
          </caption>
          <thead>
            <tr>
              {columns.map(({ name, numeric }, index) => (
                <th key={index} scope="col" className={numeric ? "numeric" : undefined}>
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((row, index) => (
              <tr key={first + index}>
                {row.map((cell, column) =>
                  column === 0 && columns[0]?.numeric !== true ? (
                    <th key={column} scope="row">
                      <Cell cell={cell} />
                    </th>
                  ) : (
                    <td key={column} className={columns[column]?.numeric ? "numeric" : undefined}>
                      <Cell cell={cell} />
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length === 0 ? (
        <p className="meta">No values to show.</p>
      ) : (
        <div className="chart-table-pages">
          <p className="meta" aria-live="polite">
            {rows.length > TABLE_PAGE_SIZE
              ? `Rows ${countFormat.format(first + 1)}–${countFormat.format(first + shown.length)} of ${countFormat.format(rows.length)}`
              : `${countFormat.format(rows.length)} ${rows.length === 1 ? "row" : "rows"}`}
          </p>
          {rows.length > TABLE_PAGE_SIZE ? (
            <>
              <button
                type="button"
                className="button"
                aria-disabled={at === 0 || undefined}
                onClick={() => turn(at - 1)}
              >
                Previous rows
              </button>
              <button
                type="button"
                className="button"
                aria-disabled={at === pages - 1 || undefined}
                onClick={() => turn(at + 1)}
              >
                Next rows
              </button>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** The chart's tables: its own values, then a comparison's. */
export function ChartTables({ tables }: { tables: readonly ChartTable[] }) {
  return (
    <div className="chart-tables">
      {tables.map((table, index) => (
        <OneTable key={`${index} ${table.caption}`} table={table} />
      ))}
    </div>
  );
}
