import {
  castImportCell,
  DATE_ORDERS,
  IMPORT_COLUMN_TYPES,
  slashDateOrders,
  type DateOrder,
  type ImportColumnType,
  type ImportIssue,
} from "@livecolab/shared";
import { Fragment } from "react";
import { AlertIcon } from "../components/icons";
import type { UploadPreview } from "./api";

/** The editor's choice for one column: its type and, for slash dates, their order. */
export interface ColumnChoice {
  type: ImportColumnType;
  dateOrder?: DateOrder;
}

const TYPE_LABELS: Record<ImportColumnType, string> = {
  number: "Number",
  boolean: "True/false",
  date: "Date",
  string: "Text",
};

const ORDER_LABELS: Record<DateOrder, string> = {
  dmy: "Day/month/year",
  mdy: "Month/day/year",
};

// These depend on the chosen types; the preview checks each shown cell itself instead.
const TYPE_ISSUES: ReadonlySet<ImportIssue["code"]> = new Set([
  "type_mismatch",
  "number_precision",
]);

// What a finding means for one row, said under that row; other findings keep their message.
const ROW_NOTES: Partial<Record<ImportIssue["code"], string>> = {
  extra_values: "Has more values than the header; the extra values are dropped.",
  short_rows: "Has fewer values than the header; the missing values are empty.",
  nested_json: "Has a value nested too deep or a list, kept as JSON text.",
};

/** Whether a column needs a date order: chosen as a date, with slash dates in the file. */
export function needsDateOrder(upload: UploadPreview, index: number, choice: ColumnChoice) {
  if (choice.type !== "date") return false;
  if (upload.columns[index]?.dateOrder !== undefined) return true;
  return upload.rows.some((row) => {
    const cell = row[index];
    return cell !== null && cell !== undefined && slashDateOrders(cell).length > 0;
  });
}

/** The shown cells of `row` that the chosen types would leave empty, by column index. */
function lostCells(row: readonly (string | null)[], choices: readonly ColumnChoice[]): number[] {
  return choices.flatMap((choice, index) => {
    const cell = row[index];
    if (cell === null || cell === undefined) return [];
    // A date column without its order yet is flagged at its order choice, not at each cell.
    if (choice.type === "date" && choice.dateOrder === undefined && slashDateOrders(cell).length)
      return [];
    return castImportCell(cell, choice) === undefined ? [index] : [];
  });
}

/**
 * The upload's first rows with each column's type and date order choice. Notes about a row sit
 * in a line under it: the file's findings for that row, and the shown cells the chosen types
 * would leave empty, checked again whenever a type changes (DESIGN.md: validation next to the
 * affected row).
 */
export function ImportPreview({
  upload,
  choices,
  orderErrors,
  onChange,
}: {
  upload: UploadPreview;
  choices: readonly ColumnChoice[];
  orderErrors: Readonly<Record<number, string>>;
  onChange: (index: number, choice: ColumnChoice) => void;
}) {
  const rowIssues = (rowNumber: number) =>
    upload.issues.filter(
      (issue) => !TYPE_ISSUES.has(issue.code) && issue.rows?.includes(rowNumber) === true,
    );

  return (
    <div className="preview-table-wrap">
      <table className="data-table preview-table">
        <caption className="visually-hidden">
          Preview of the first {upload.rows.length} rows
        </caption>
        <thead>
          <tr>
            <th scope="col" className="preview-row-number">
              Row
            </th>
            {upload.columns.map((column, index) => {
              const choice = choices[index] ?? { type: column.type };
              const typeId = `column-type-${index}`;
              const orderId = `column-order-${index}`;
              const errorId = `column-order-error-${index}`;
              const orderError = orderErrors[index];
              return (
                <th key={index} scope="col">
                  <div className="preview-column">
                    <span className="preview-column-name">{column.name}</span>
                    <label className="visually-hidden" htmlFor={typeId}>
                      Type of {column.name}
                    </label>
                    <select
                      id={typeId}
                      className="field-input"
                      value={choice.type}
                      onChange={(event) =>
                        onChange(index, { type: event.target.value as ImportColumnType })
                      }
                    >
                      {IMPORT_COLUMN_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {TYPE_LABELS[type]}
                          {type === column.type ? " (suggested)" : ""}
                        </option>
                      ))}
                    </select>
                    {needsDateOrder(upload, index, choice) ? (
                      <>
                        <label className="visually-hidden" htmlFor={orderId}>
                          Date order of {column.name}
                        </label>
                        <select
                          id={orderId}
                          className="field-input"
                          value={choice.dateOrder ?? ""}
                          aria-invalid={orderError === undefined ? undefined : true}
                          aria-describedby={orderError === undefined ? undefined : errorId}
                          onChange={(event) =>
                            onChange(index, {
                              type: "date",
                              ...(event.target.value === ""
                                ? {}
                                : { dateOrder: event.target.value as DateOrder }),
                            })
                          }
                        >
                          <option value="">Choose date order</option>
                          {DATE_ORDERS.map((order) => (
                            <option key={order} value={order}>
                              {ORDER_LABELS[order]}
                            </option>
                          ))}
                        </select>
                        {orderError === undefined ? null : (
                          <p id={errorId} className="field-error">
                            <AlertIcon small />
                            {orderError}
                          </p>
                        )}
                      </>
                    ) : null}
                  </div>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {upload.rows.map((row, rowIndex) => {
            const rowNumber = rowIndex + 1;
            const lost = lostCells(row, choices);
            const notes = [
              ...rowIssues(rowNumber).map((issue) => ROW_NOTES[issue.code] ?? issue.message),
              ...(lost.length === 0
                ? []
                : [
                    `Left empty as ${lost
                      .map((index) => {
                        const choice = choices[index];
                        const name = upload.columns[index]?.name ?? "";
                        return `${choice === undefined ? "" : TYPE_LABELS[choice.type].toLowerCase()} (${name})`;
                      })
                      .join(", ")}.`,
                  ]),
            ];
            return (
              <Fragment key={rowIndex}>
                <tr className={notes.length > 0 ? "preview-row-flagged" : undefined}>
                  <th scope="row" className="preview-row-number tabular-nums">
                    {rowNumber}
                  </th>
                  {upload.columns.map((_, index) => (
                    <td
                      key={index}
                      className={lost.includes(index) ? "preview-cell-lost" : undefined}
                    >
                      {row[index] ?? ""}
                    </td>
                  ))}
                </tr>
                {notes.length === 0 ? null : (
                  <tr className="preview-row-note">
                    <td colSpan={upload.columns.length + 1}>
                      <AlertIcon small />
                      <span>
                        Row {rowNumber}: {notes.join(" ")}
                      </span>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
