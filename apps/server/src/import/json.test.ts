import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN } from "../test/http.js";
import { codes, uploadHelpers } from "../test/uploads.js";

// JSON upload (V-DATA-02-1 upload part, V-SEC-08-1 files): an array of objects or
// {columns, rows} previews like CSV; nested objects flatten one level, deeper values and lists
// stay JSON text with a warning; anything else is rejected with a report.

const db = createDb(process.env.DATABASE_URL ?? "");
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  uploadLimit: { burst: 1000, perSecond: 1000 },
});
const { workspace, upload, preview, rejection } = uploadHelpers(app, db);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
});

describe("JSON shapes", () => {
  it("reads an array of objects, with a column per key in the order keys first appear", async () => {
    const { session, workspaceId } = await workspace("json-rows");
    const result = await preview(session, workspaceId, "rows.json");
    expect(result).toMatchObject({
      fileType: "json",
      status: "succeeded",
      rowCount: 3,
      issues: [],
    });
    expect(result.columns).toEqual([
      { name: "city", type: "string" },
      { name: "population", type: "number" },
      { name: "capital", type: "boolean" },
      { name: "founded", type: "date" },
    ]);
    expect(result.rows).toEqual([
      ["Oslo", "709037", "true", null],
      ["Bergen", "285601", "false", null],
      ["Trondheim", "212660", "false", "0997-01-01"],
    ]);
  });

  it('reads {"columns", "rows"}', async () => {
    const { session, workspaceId } = await workspace("json-columns");
    const result = await preview(session, workspaceId, "columns-rows.json");
    expect(result.columns).toEqual([
      { name: "day", type: "date" },
      { name: "temperature", type: "number" },
      { name: "note", type: "string" },
    ]);
    expect(result.rows).toEqual([
      ["2024-06-01", "18.5", "sunny"],
      ["2024-06-02", "16", null],
      ["2024-06-03", "21.25", "warm"],
    ]);
    expect(result.issues).toEqual([]);
  });

  it("flattens nested objects one level and keeps deeper values and lists as JSON text", async () => {
    const { session, workspaceId } = await workspace("json-nested");
    const result = await preview(session, workspaceId, "nested.json");
    expect(result.columns).toEqual([
      { name: "id", type: "number" },
      { name: "location.lat", type: "number" },
      { name: "location.lon", type: "number" },
      { name: "tags", type: "string" },
      { name: "location.address", type: "string" },
    ]);
    expect(result.rows).toEqual([
      ["1", "59.91", "10.75", '["a","b"]', null],
      ["2", "60.39", "5.32", "[]", '{"street":"Bryggen"}'],
    ]);
    expect(result.status).toBe("partial");
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "nested_json",
        severity: "warning",
        column: "tags",
        rows: [1, 2],
      }),
      expect.objectContaining({
        code: "nested_json",
        severity: "warning",
        column: "location.address",
        rows: [2],
      }),
    ]);
  });

  it("keeps a key with a dot and the same nested path as two columns", async () => {
    const { session, workspaceId } = await workspace("json-paths");
    const result = await preview(
      session,
      workspaceId,
      "paths.json",
      Buffer.from('[{"a.b": 1, "a": {"b": 2}}]'),
    );
    expect(result.columns.map((column) => column.name)).toEqual(["a.b", "a.b_2"]);
    expect(result.rows).toEqual([["1", "2"]]);
    expect(codes(result.issues)).toEqual(["header_renamed"]);
  });

  it("keeps every digit of a number, and never rounds one a stored number cannot hold", async () => {
    const { session, workspaceId } = await workspace("json-precision");
    // Nine ordinary rows, then one whose numbers a stored number would change.
    const records = Array.from(
      { length: 9 },
      (_, i) => `{"id": ${i}, "price": 19.99, "ratio": 1.50}`,
    );
    records.push('{"id": 12345678901234567890, "price": 0.30000000000000001, "ratio": 1e-400}');
    const result = await preview(
      session,
      workspaceId,
      "numbers.json",
      Buffer.from(`[${records.join(",")}]`),
    );
    // As written in the file, not as JavaScript would round or reformat them.
    expect(result.rows[0]).toEqual(["0", "19.99", "1.50"]);
    expect(result.rows[9]).toEqual(["12345678901234567890", "0.30000000000000001", "1e-400"]);
    expect(result.columns.map((column) => column.type)).toEqual(["number", "number", "number"]);
    // Each lost value is listed for confirmation instead of being rounded.
    expect(result.issues).toEqual(
      ["id", "price", "ratio"].map((column, index) =>
        expect.objectContaining({
          code: "number_precision",
          column,
          values: [["12345678901234567890", "0.30000000000000001", "1e-400"][index]],
          rows: [10],
          requiresConfirmation: true,
        }),
      ),
    );
  });

  it("names a renamed column in its JSON-text warning", async () => {
    const { session, workspaceId } = await workspace("json-renamed");
    const result = await preview(
      session,
      workspaceId,
      "renamed.json",
      Buffer.from('{"columns": ["a", "a"], "rows": [[1, [2]]]}'),
    );
    expect(result.issues.map((issue) => [issue.code, issue.column])).toEqual([
      ["header_renamed", "a_2"],
      ["nested_json", "a_2"],
    ]);
  });

  it("keeps __proto__ and constructor keys as plain data", async () => {
    const { session, workspaceId } = await workspace("json-proto");
    const result = await preview(
      session,
      workspaceId,
      "proto.json",
      Buffer.from('[{"__proto__": {"polluted": 1}, "constructor": 2}]'),
    );
    expect(result.columns.map((column) => column.name)).toEqual([
      "__proto__.polluted",
      "constructor",
    ]);
    expect(result.rows).toEqual([["1", "2"]]);
    expect(Object.prototype).not.toHaveProperty("polluted");
  });

  it("reads JSON with a byte order mark", async () => {
    const { session, workspaceId } = await workspace("json-bom");
    const result = await preview(
      session,
      workspaceId,
      "bom.json",
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('[{"a": "x"}]')]),
    );
    expect(result.columns).toEqual([{ name: "a", type: "string" }]);
  });
});

describe("rejected JSON files", () => {
  it("rejects invalid JSON, other shapes, empty data, and binary content with a report", async () => {
    const { session, workspaceId } = await workspace("json-bad");
    expect(codes((await rejection(session, workspaceId, "invalid.json")).report.issues)).toEqual([
      "unparseable",
    ]);
    const cases: [string, string][] = [
      ['{"city": "Oslo"}', "unparseable"],
      ["[1, 2, 3]", "unparseable"],
      ['[{"a": 1}, [2]]', "unparseable"],
      ['{"columns": ["a"], "rows": [[1]], "extra": true}', "unparseable"],
      ['{"columns": ["a", 2], "rows": []}', "unparseable"],
      ['"just text"', "unparseable"],
      ["[]", "empty_file"],
      ["[{}, {}]", "empty_file"],
      ['{"columns": ["a"], "rows": []}', "no_rows"],
      ["", "empty_file"],
    ];
    for (const [content, code] of cases) {
      const body = await rejection(session, workspaceId, "data.json", Buffer.from(content));
      expect(codes(body.report.issues), content).toEqual([code]);
      expect(body.report.fileType).toBe("json");
    }
    const binary = await rejection(
      session,
      workspaceId,
      "data.json",
      Buffer.from([0x5b, 0x00, 0x5d]),
    );
    expect(codes(binary.report.issues)).toEqual(["content_mismatch"]);
  });

  it("rejects values nested too deeply to keep, without failing the request", async () => {
    const { session, workspaceId } = await workspace("json-deep");
    const depth = 100_000;
    const deep = `[{"a": {"b": ${"[".repeat(depth)}${"]".repeat(depth)}}}]`;
    const response = await upload(session, workspaceId, "deep.json", Buffer.from(deep));
    expect(response.statusCode).toBe(422);
  });

  it("refuses a sheet name for a JSON file", async () => {
    const { session, workspaceId } = await workspace("json-sheet");
    const response = await upload(session, workspaceId, "rows.json", '[{"a": 1}]', {
      before: [{ field: "sheet", content: "Sheet1" }],
    });
    expect(response.statusCode).toBe(400);
    expect(response.json<{ message: string }>().message).toContain("Only Excel files");
  });
});
