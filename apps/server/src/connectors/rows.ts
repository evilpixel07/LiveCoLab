import { randomUUID } from "node:crypto";
import type { DatasetColumn } from "@livecolab/shared";
import { positionKey } from "../datasets/rows.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { ProviderColumn, ProviderTable } from "./providers.js";

/** Rows per insert statement while writing a provider's table. */
const INSERT_BATCH = 1000;

type Cells = Record<string, string | number | boolean | null>;

/** The table's columns with IDs; those in `previous` under the same name keep theirs. */
export function columnsWithIds(
  columns: readonly ProviderColumn[],
  previous: readonly { id: string; name: string }[] = [],
): DatasetColumn[] {
  const ids = new Map(previous.map((column) => [column.name, column.id]));
  return columns.map(({ name, type, unit }) => ({
    id: ids.get(name) ?? randomUUID(),
    name,
    type,
    ...(unit === undefined ? {} : { unit }),
  }));
}

/** What a row is about: its values other than numbers, such as the date and the currency. */
function rowKey(columns: readonly DatasetColumn[], data: Cells): string {
  return JSON.stringify(
    columns.filter((column) => column.type !== "number").map((column) => data[column.id] ?? null),
  );
}

export interface StoredRow {
  rowId: string;
  data: Cells;
}

/**
 * The table's rows in order, with IDs. With `previous`, the rows stored now, a row about the
 * same date (and currency) keeps its ID, so what points at it still does after a refresh.
 */
export function rowsWithIds(
  columns: readonly DatasetColumn[],
  rows: ProviderTable["rows"],
  previous: readonly StoredRow[] = [],
): StoredRow[] {
  const ids = new Map(previous.map((row) => [rowKey(columns, row.data), row.rowId]));
  return rows.map((row) => {
    const data: Cells = {};
    columns.forEach((column, index) => {
      data[column.id] = row[index] ?? null;
    });
    const key = rowKey(columns, data);
    const rowId = ids.get(key) ?? randomUUID();
    // Each ID is used once, even if a provider repeats a row.
    ids.delete(key);
    return { rowId, data };
  });
}

/** Whether both hold the same rows, with the same cells, in the same order. */
export function sameRows(
  columns: readonly DatasetColumn[],
  before: readonly StoredRow[],
  after: readonly StoredRow[],
): boolean {
  return (
    before.length === after.length &&
    before.every((row, index) => {
      const other = after[index];
      return (
        other?.rowId === row.rowId &&
        // By value, so a −0 from the provider equals the 0 the database keeps.
        columns.every(({ id }) => (row.data[id] ?? null) === (other.data[id] ?? null))
      );
    })
  );
}

export async function insertRows(
  tx: Prisma.TransactionClient,
  datasetId: string,
  rows: readonly StoredRow[],
): Promise<void> {
  for (let start = 0; start < rows.length; start += INSERT_BATCH) {
    await tx.datasetRow.createMany({
      data: rows.slice(start, start + INSERT_BATCH).map((row, offset) => ({
        datasetId,
        ...row,
        position: positionKey(start + offset),
      })),
    });
  }
}
