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

/**
 * Writes the table's rows in order. With `previous`, the rows being replaced, a row about the
 * same date (and currency) keeps its ID, so what points at it still does after a refresh.
 */
export async function insertTableRows(
  tx: Prisma.TransactionClient,
  datasetId: string,
  columns: readonly DatasetColumn[],
  rows: ProviderTable["rows"],
  previous: readonly { rowId: string; data: Prisma.JsonValue }[] = [],
): Promise<void> {
  const ids = new Map(previous.map((row) => [rowKey(columns, row.data as Cells), row.rowId]));
  for (let start = 0; start < rows.length; start += INSERT_BATCH) {
    const batch = rows.slice(start, start + INSERT_BATCH).map((row, offset) => {
      const data: Cells = {};
      columns.forEach((column, index) => {
        data[column.id] = row[index] ?? null;
      });
      const key = rowKey(columns, data);
      const rowId = ids.get(key) ?? randomUUID();
      // Each ID is used once, even if a provider repeats a row.
      ids.delete(key);
      return { datasetId, rowId, position: positionKey(start + offset), data };
    });
    await tx.datasetRow.createMany({ data: batch });
  }
}
