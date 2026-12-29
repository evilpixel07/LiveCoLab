import { CELL_TEXT_MAX_LENGTH, type CellValue } from "@livecolab/shared";
import { useId, useRef, useState } from "react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { LockIcon, PlusIcon, TrashIcon } from "../components/icons";
import { cellValue } from "./cellValue";
import { TABLE_PAGE_SIZE, TablePages } from "./ChartTables";
import { CommitInput } from "./CommitInput";
import { rowName, type ChartEdit, type ChartState } from "./store";

function cellText(value: CellValue | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * The data grid (RTV-03): the chart's dataset, one editable field per cell, with Add row, an
 * insert-below and a delete action on each row. Cell edits, inserts, and deletes are dataset
 * operations addressed by row ID; a delete asks for confirmation first. The grid scrolls in its
 * own container, a page of rows at a time: thousands of rows of fields would hold up the page.
 * Read-only datasets show their data with every control disabled.
 */
export function DataGrid({
  chart,
  editable,
  onEdit,
  newRowId = () => crypto.randomUUID(),
}: {
  chart: ChartState;
  editable: boolean;
  onEdit: (edit: ChartEdit) => string | null;
  newRowId?: () => string;
}) {
  const { columns, rows } = chart;
  const canEdit = editable && !chart.datasetReadOnly;
  const scroller = useRef<HTMLDivElement>(null);
  const noticeId = useId();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  // The row being typed in. Its page stays open when rows added or deleted elsewhere move it, so
  // that nobody else's change takes away what is typed.
  const [typingIn, setTypingIn] = useState<string | null>(null);
  const typingAt = typingIn === null ? -1 : rows.findIndex((row) => row.id === typingIn);
  const lastPage = Math.max(0, Math.ceil(rows.length / TABLE_PAGE_SIZE) - 1);
  const at = typingAt === -1 ? Math.min(page, lastPage) : Math.floor(typingAt / TABLE_PAGE_SIZE);
  const first = at * TABLE_PAGE_SIZE;
  const confirmingRow = rows.find((row) => row.id === confirming);
  const labelOf = (row: (typeof rows)[number], index: number) =>
    rowName(columns, row) ?? `row ${index + 1}`;

  function send(edit: ChartEdit) {
    setError(onEdit(edit));
  }

  /** Adds a row at `index`, and opens the page it is on. */
  function insertAt(index: number) {
    send({
      kind: "insertRow",
      rowId: newRowId(),
      afterRowId: rows[index - 1]?.id ?? null,
      values: {},
    });
    const to = Math.floor(index / TABLE_PAGE_SIZE);
    if (to === at) return;
    setPage(to);
    // The button pressed may be on the page that closes; keep focus in the grid.
    scroller.current?.focus();
  }

  function confirmDelete() {
    if (confirming !== null) send({ kind: "deleteRow", rowId: confirming });
    setConfirming(null);
    // The row and its delete button are gone; keep focus in the grid.
    scroller.current?.focus();
  }

  const confirmingIndex = rows.findIndex((row) => row.id === confirming);
  return (
    <section className="data-grid" aria-labelledby={`${noticeId}-title`}>
      <div className="data-grid-header">
        <h2 className="panel-title" id={`${noticeId}-title`}>
          {chart.datasetName}
        </h2>
        <button
          type="button"
          className="button"
          disabled={!canEdit}
          onClick={() => insertAt(rows.length)}
        >
          <PlusIcon small />
          Add row
        </button>
      </div>
      {chart.rawRows === "none" ? (
        <p className="meta data-grid-notice" id={noticeId}>
          These are the rows after the dataset’s steps, as the chart draws them.
        </p>
      ) : chart.datasetReadOnly ? (
        <p className="meta data-grid-notice" id={noticeId}>
          <LockIcon small />
          This dataset comes from a public source, so its data can’t be edited here.
        </p>
      ) : null}
      {error === null ? null : (
        <p className="field-error meta" role="alert">
          {error}
        </p>
      )}
      <div
        ref={scroller}
        className="data-grid-scroll"
        // A scrollable region must be reachable by keyboard.
        tabIndex={0}
        role="region"
        aria-label={`${chart.datasetName} rows`}
      >
        <table className="data-table">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.id} scope="col">
                  {column.name}
                </th>
              ))}
              <th scope="col">
                <span className="visually-hidden">Row actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(first, first + TABLE_PAGE_SIZE).map((row, offset) => {
              const index = first + offset;
              const name = labelOf(row, index);
              return (
                <tr
                  key={row.id}
                  onFocus={(event) => {
                    if (event.target instanceof HTMLInputElement) setTypingIn(row.id);
                  }}
                  onBlur={() => {
                    setPage(at);
                    setTypingIn(null);
                  }}
                >
                  {columns.map((column) => (
                    <td key={column.id}>
                      <CommitInput
                        className={
                          column.type === "number"
                            ? "cell-input cell-input-number tabular-nums"
                            : "cell-input"
                        }
                        label={`${column.name}, ${name}`}
                        value={cellText(row.data[column.id])}
                        disabled={!canEdit}
                        describedBy={chart.datasetReadOnly ? noticeId : undefined}
                        numeric={column.type === "number"}
                        maxLength={CELL_TEXT_MAX_LENGTH}
                        onCommit={(draft) => {
                          const parsed = cellValue(column, draft);
                          if ("error" in parsed) return parsed.error;
                          return onEdit({
                            kind: "setCell",
                            rowId: row.id,
                            columnId: column.id,
                            value: parsed.value,
                          });
                        }}
                      />
                    </td>
                  ))}
                  <td className="data-grid-actions">
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Insert a row after ${name}`}
                      disabled={!canEdit}
                      onClick={() => insertAt(index + 1)}
                    >
                      <PlusIcon small />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Delete ${name}`}
                      disabled={!canEdit}
                      onClick={() => setConfirming(row.id)}
                    >
                      <TrashIcon small />
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 ? <p className="meta data-grid-empty">No rows yet. Add one.</p> : null}
      </div>
      {lastPage > 0 ? (
        <TablePages rows={rows.length} page={at} onTurn={setPage} noun="data rows" />
      ) : null}
      <ConfirmDialog
        // Closes by itself if someone else deletes the row first.
        open={confirmingRow !== undefined && canEdit}
        title="Delete this row?"
        confirmLabel="Delete row"
        onConfirm={confirmDelete}
        onCancel={() => setConfirming(null)}
      >
        {confirmingRow === undefined
          ? ""
          : `${labelOf(confirmingRow, confirmingIndex)} is removed for everyone using this dataset. This can’t be undone.`}
      </ConfirmDialog>
    </section>
  );
}
