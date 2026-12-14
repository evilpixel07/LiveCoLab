import { CELL_TEXT_MAX_LENGTH, type CellValue, type DatasetColumn } from "@livecolab/shared";
import { useId, useRef, useState } from "react";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { LockIcon, PlusIcon, TrashIcon } from "../components/icons";
import { CommitInput } from "./CommitInput";
import { rowName, type ChartEdit, type ChartState } from "./store";

function cellText(value: CellValue | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * The value to send for a typed cell. An emptied cell is sent as "", which the shared operation
 * schema turns into null, the one stored form of an empty cell.
 */
function cellValue(column: DatasetColumn, draft: string): { value: unknown } | { error: string } {
  if (column.type !== "number") return { value: draft };
  const text = draft.trim();
  if (text === "") return { value: "" };
  const number = Number(text);
  return Number.isFinite(number) ? { value: number } : { error: "Enter a number." };
}

/**
 * The data grid (RTV-03): the chart's dataset, one editable field per cell, with Add row, an
 * insert-below and a delete action on each row. Cell edits, inserts, and deletes are dataset
 * operations addressed by row ID; a delete asks for confirmation first. The grid scrolls in its
 * own container. Read-only datasets show their data with every control disabled.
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
  const confirmingRow = rows.find((row) => row.id === confirming);
  const labelOf = (row: (typeof rows)[number], index: number) =>
    rowName(columns, row) ?? `row ${index + 1}`;

  function send(edit: ChartEdit) {
    setError(onEdit(edit));
  }

  function insertAfter(afterRowId: string | null) {
    send({ kind: "insertRow", rowId: newRowId(), afterRowId, values: {} });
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
          onClick={() => insertAfter(rows.at(-1)?.id ?? null)}
        >
          <PlusIcon small />
          Add row
        </button>
      </div>
      {chart.datasetReadOnly ? (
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
            {rows.map((row, index) => {
              const name = labelOf(row, index);
              return (
                <tr key={row.id}>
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
                      onClick={() => insertAfter(row.id)}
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
