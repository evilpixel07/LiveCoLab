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

/** Which rows of a long table are shown, with buttons for the pages before and after. */
export function TablePages({
  rows,
  page,
  onTurn,
  noun = "rows",
}: {
  rows: number;
  page: number;
  onTurn: (page: number) => void;
  /** What the buttons turn, so that two sets of pages on one screen have different names. */
  noun?: string;
}) {
  const pages = Math.max(1, Math.ceil(rows / TABLE_PAGE_SIZE));
  const first = page * TABLE_PAGE_SIZE;
  const last = Math.min(first + TABLE_PAGE_SIZE, rows);
  const turn = (to: number) => {
    if (to >= 0 && to < pages) onTurn(to);
  };
  return (
    <div className="chart-table-pages">
      <p className="meta" aria-live="polite">
        {pages > 1
          ? `Rows ${countFormat.format(first + 1)}–${countFormat.format(last)} of ${countFormat.format(rows)}`
          : `${countFormat.format(rows)} ${rows === 1 ? "row" : "rows"}`}
      </p>
      {pages > 1 ? (
        <>
          <button
            type="button"
            className="button"
            aria-disabled={page === 0 || undefined}
            onClick={() => turn(page - 1)}
          >
            Previous {noun}
          </button>
          <button
            type="button"
            className="button"
            aria-disabled={page === pages - 1 || undefined}
            onClick={() => turn(page + 1)}
          >
            Next {noun}
          </button>
        </>
      ) : null}
    </div>
  );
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
        <TablePages rows={rows.length} page={at} onTurn={setPage} />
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
