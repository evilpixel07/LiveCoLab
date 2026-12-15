import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_TTL_MS,
  uploadPreviewResponseSchema,
  uploadRejectedResponseSchema,
  type ImportIssue,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import {
  NO_AUTH_RATE_LIMITS,
  TEST_APP_ORIGIN,
  cookieValue,
  injectWithCsrf,
  multipartFile,
} from "../test/http.js";
import { inferColumnType } from "./table.js";

// CSV upload (V-DATA-01-1 upload part, V-DATA-04-1, V-SEC-07-1 uploads, V-SEC-08-1 files):
// valid files are parsed into a 100-row preview with inferred types and kept as a pending
// upload; files that break a limit or check are rejected with a report naming it.

const db = createDb(process.env.DATABASE_URL ?? "");
// Uploads are unlimited here; the limit has its own app below.
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  uploadLimit: { burst: 1000, perSecond: 1000 },
});
const limitedApp = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
});

afterAll(async () => {
  await app.close();
  await limitedApp.close();
  await db.$disconnect();
});

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

async function register(label: string, on: FastifyInstance = app) {
  const response = await injectWithCsrf(on, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      email: `${label}-${randomUUID()}@example.com`,
      displayName: `${label} tester`,
      password: "a long enough password",
    },
  });
  expect(response.statusCode).toBe(201);
  const userId = response.json<{ user: { id: string } }>().user.id;
  return { session: cookieValue(response, SESSION_COOKIE), userId };
}

/** A new user's own workspace (they are its admin). */
async function workspace(label: string, on: FastifyInstance = app) {
  const owner = await register(label, on);
  const created = await injectWithCsrf(on, {
    method: "POST",
    url: "/api/workspaces",
    payload: { name: `${label} imports` },
    cookies: { [SESSION_COOKIE]: owner.session },
  });
  return { ...owner, workspaceId: created.json<{ workspace: { id: string } }>().workspace.id };
}

function upload(
  session: string | null,
  workspaceId: string,
  fileName: string,
  content: Buffer | string,
  options?: Parameters<typeof multipartFile>[2],
  on: FastifyInstance = app,
) {
  const body = multipartFile(fileName, content, options);
  return injectWithCsrf(on, {
    method: "POST",
    url: `/api/workspaces/${workspaceId}/datasets/uploads`,
    payload: body.payload,
    headers: body.headers,
    ...(session === null ? {} : { cookies: { [SESSION_COOKIE]: session } }),
  });
}

async function preview(session: string, workspaceId: string, fileName: string, content?: Buffer) {
  const response = await upload(session, workspaceId, fileName, content ?? fixture(fileName));
  expect(response.statusCode, response.body.slice(0, 300)).toBe(201);
  return uploadPreviewResponseSchema.parse(response.json()).upload;
}

async function rejection(session: string, workspaceId: string, fileName: string, content?: Buffer) {
  const response = await upload(session, workspaceId, fileName, content ?? fixture(fileName));
  expect(response.statusCode, response.body.slice(0, 300)).toBe(422);
  return uploadRejectedResponseSchema.parse(response.json());
}

const codes = (issues: ImportIssue[]) => issues.map((issue) => issue.code);

/** What uploads stored for a workspace: pending uploads and import reports. */
async function storedFor(workspaceId: string) {
  const [pending, reports] = await Promise.all([
    db.pendingUpload.findMany({ where: { workspaceId } }),
    db.importReport.findMany({ where: { workspaceId } }),
  ]);
  return { pending, reports };
}

describe("valid CSV files", () => {
  it("previews the first 100 rows with inferred types and keeps the parsed cells for 30 minutes", async () => {
    const { session, workspaceId, userId } = await workspace("valid");
    const before = Date.now();
    const result = await preview(session, workspaceId, "valid.csv");

    expect(result).toMatchObject({
      fileName: "valid.csv",
      fileType: "csv",
      status: "succeeded",
      rowCount: 120,
      issues: [],
    });
    expect(result.columns).toEqual([
      { name: "date", type: "date" },
      { name: "region", type: "string" },
      { name: "visits", type: "number" },
      { name: "conversion", type: "number" },
      { name: "active", type: "boolean" },
    ]);
    expect(result.rows).toHaveLength(100);
    // The preview shows the file's values; nothing is cast before the confirm.
    expect(result.rows[0]).toEqual(["2024-01-01", "North", "100", "0", "true"]);
    expect(result.rows[3]).toEqual(["2024-01-04", "East, coastal", "121", "0.3", "true"]);
    expect(result.rows[99]).toEqual(["2024-04-09", "West", "793", "0.9", "true"]);

    const stored = await db.pendingUpload.findUniqueOrThrow({ where: { id: result.id } });
    expect(stored).toMatchObject({ workspaceId, createdById: userId, rowCount: 120 });
    const expiresAt = new Date(result.expiresAt).getTime();
    expect(stored.expiresAt.getTime()).toBe(expiresAt);
    expect(expiresAt - before).toBeGreaterThanOrEqual(UPLOAD_TTL_MS);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(UPLOAD_TTL_MS);
    // All 120 rows, as trimmed text for the confirm to cast; not the file's bytes.
    const cells = JSON.parse(gunzipSync(stored.cells).toString("utf8")) as unknown[][];
    expect(cells).toHaveLength(120);
    expect(cells[119]).toEqual(["2024-04-29", "West", "933", "0.9", "false"]);
  });

  it("detects semicolons, suggests the date order the values settle, and skips blank lines", async () => {
    const { session, workspaceId } = await workspace("semicolon");
    const result = await preview(session, workspaceId, "semicolon.csv");
    expect(result.columns).toEqual([
      { name: "name", type: "string" },
      { name: "score", type: "number" },
      // 31/12/2023 and 15/06/2024 are only valid day first.
      { name: "joined", type: "date", dateOrder: "dmy" },
    ]);
    expect(result.rows).toEqual([
      ["Ada", "91.5", "03/04/2024"],
      ["Grace", "88", "31/12/2023"],
      ["Linus", "79.25", "15/06/2024"],
    ]);
    // A note says how the dates were read; it does not make the import partial.
    expect(result.status).toBe("succeeded");
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "date_order", severity: "note", column: "joined" }),
    ]);
  });

  it("drops the byte order mark and detects tabs", async () => {
    const { session, workspaceId } = await workspace("bom");
    const result = await preview(session, workspaceId, "bom.csv");
    expect(result.columns).toEqual([
      { name: "city", type: "string" },
      { name: "population", type: "number" },
    ]);
    expect(result.rows).toEqual([
      ["Zürich", "421878"],
      ["München", "1512491"],
      ["São Paulo", "11451245"],
    ]);
    expect(result.issues).toEqual([]);
  });
});

describe("headers that are object property names", () => {
  it("keeps __proto__ and constructor as plain column names", async () => {
    const { session, workspaceId } = await workspace("proto");
    const result = await preview(
      session,
      workspaceId,
      "proto.csv",
      Buffer.from("__proto__,constructor\n1,x\n"),
    );
    expect(result.columns).toEqual([
      { name: "__proto__", type: "number" },
      { name: "constructor", type: "string" },
    ]);
    expect(result.rows).toEqual([["1", "x"]]);
  });
});

describe("files imported as partial", () => {
  it("renames empty and duplicate headers with a warning for each", async () => {
    const { session, workspaceId } = await workspace("headers");
    const result = await preview(session, workspaceId, "duplicate-headers.csv");
    expect(result.columns.map((column) => column.name)).toEqual([
      "name",
      "column_2",
      "name_2",
      "value",
    ]);
    expect(result.status).toBe("partial");
    expect(result.issues).toEqual([
      expect.objectContaining({ code: "header_renamed", severity: "warning", column: "column_2" }),
      expect.objectContaining({ code: "header_renamed", severity: "warning", column: "name_2" }),
    ]);
    expect(result.rows).toEqual([
      ["A", "x", "B", "1"],
      ["C", "y", "D", "2"],
    ]);
  });

  it("asks to confirm values a type would empty and extra values, and pads short rows", async () => {
    const { session, workspaceId } = await workspace("types");
    const result = await preview(session, workspaceId, "bad-types.csv");
    expect(result.columns).toEqual([
      { name: "item", type: "string" },
      { name: "amount", type: "number" },
      { name: "ok", type: "boolean" },
    ]);
    expect(result.status).toBe("partial");
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "extra_values",
        severity: "warning",
        rows: [12],
        values: ["extra"],
        requiresConfirmation: true,
      }),
      expect.objectContaining({ code: "short_rows", severity: "note", rows: [11] }),
      expect.objectContaining({
        code: "type_mismatch",
        severity: "warning",
        column: "amount",
        rows: [3],
        rowCount: 1,
        values: ["n/a"],
        requiresConfirmation: true,
      }),
    ]);
    // Nothing is emptied or dropped yet: the confirm does that once acknowledged.
    expect(result.rows[2]).toEqual(["c", "n/a", "true"]);
    expect(result.rows[10]).toEqual(["k", "11", null]);
    expect(result.rows[11]).toEqual(["l", "12", "true"]);
    const stored = await db.pendingUpload.findUniqueOrThrow({ where: { id: result.id } });
    expect(stored.issues).toEqual(result.issues);
    expect(stored.columns).toEqual(result.columns);
  });

  it("ignores empty extra values, such as a trailing delimiter", async () => {
    const { session, workspaceId } = await workspace("trailing");
    const result = await preview(session, workspaceId, "t.csv", Buffer.from("a,b\n1,2,\n3,4, ,\n"));
    expect(result.issues).toEqual([]);
    expect(result.status).toBe("succeeded");
  });
});

describe("slash dates", () => {
  it("leaves the order to the editor when every value fits both, and reads YYYY-MM-DD as is", async () => {
    const { session, workspaceId } = await workspace("dates");
    const ambiguous = await preview(
      session,
      workspaceId,
      "d.csv",
      Buffer.from("when,iso\n03/04/2024,2024-04-03\n05/06/2024,2024-06-05\n"),
    );
    expect(ambiguous.columns).toEqual([
      { name: "when", type: "date", dateOrder: null },
      { name: "iso", type: "date" },
    ]);
    expect(ambiguous.issues).toEqual([
      expect.objectContaining({ code: "date_order", severity: "note", column: "when" }),
    ]);
    expect(ambiguous.issues[0]?.message).toContain("Choose which");

    const us = await preview(
      session,
      workspaceId,
      "us.csv",
      Buffer.from("when\n12/31/2024\n01/15/2025\n02/03/2025\n"),
    );
    expect(us.columns).toEqual([{ name: "when", type: "date", dateOrder: "mdy" }]);
  });

  it("lists values that fit no order for confirmation, and keeps date-times as text", async () => {
    const { session, workspaceId } = await workspace("bad-dates");
    const lines = Array.from({ length: 10 }, (_, i) => `${i + 13}/01/2024,2024-01-01T10:00:00Z`);
    const result = await preview(
      session,
      workspaceId,
      "d.csv",
      Buffer.from(`when,at\n${lines.join("\n")}\n31/02/2024,x\n`),
    );
    expect(result.columns).toEqual([
      { name: "when", type: "date", dateOrder: "dmy" },
      { name: "at", type: "string" },
    ]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "type_mismatch",
        column: "when",
        rows: [11],
        values: ["31/02/2024"],
        requiresConfirmation: true,
      }),
    );
    expect(result.status).toBe("partial");
  });
});

describe("rejected files", () => {
  it("rejects each failed check with a stored report naming it, keeping nothing else", async () => {
    const { session, workspaceId, userId } = await workspace("rejects");
    const cases: [string, string][] = [
      ["too-many-rows.csv", "too_many_rows"],
      ["long-cell.csv", "cell_too_long"],
      ["fake.csv", "content_mismatch"],
      ["empty.csv", "empty_file"],
    ];
    for (const [fileName, code] of cases) {
      const body = await rejection(session, workspaceId, fileName);
      expect(codes(body.report.issues), fileName).toEqual([code]);
      expect(body.report).toMatchObject({ status: "rejected", fileName, fileType: "csv" });
      expect(body.message).toBe(body.report.issues[0]?.message);
    }
    const longCell = (await rejection(session, workspaceId, "long-cell.csv")).report.issues[0];
    expect(longCell).toMatchObject({ column: "note", rows: [2], rowCount: 1 });

    const { pending, reports } = await storedFor(workspaceId);
    expect(pending).toEqual([]);
    expect(reports).toHaveLength(5);
    for (const report of reports) {
      expect(report).toMatchObject({ status: "rejected", datasetId: null, createdById: userId });
    }
  });

  it("accepts files exactly at each limit and rejects them one over", async () => {
    const { session, workspaceId } = await workspace("limits");
    const lines = (count: number, line: (i: number) => string) =>
      Array.from({ length: count }, (_, i) => line(i)).join("\n");

    // 50,000 rows (the too-many-rows fixture has 50,001).
    const rows = await preview(
      session,
      workspaceId,
      "rows.csv",
      Buffer.from(`n\n${lines(50_000, String)}\n`),
    );
    expect(rows.rowCount).toBe(50_000);
    expect(rows.rows).toHaveLength(100);

    // 50 columns, then 51.
    const header = (count: number) => lines(count, (i) => `c${i}`).replaceAll("\n", ",");
    const fifty = await preview(
      session,
      workspaceId,
      "cols.csv",
      Buffer.from(`${header(50)}\n${"1,".repeat(49)}1\n`),
    );
    expect(fifty.columns).toHaveLength(50);
    const wide = await rejection(
      session,
      workspaceId,
      "cols.csv",
      Buffer.from(`${header(51)}\n${"1,".repeat(50)}1\n`),
    );
    expect(codes(wide.report.issues)).toEqual(["too_many_columns"]);

    // A 1,000-character cell (the long-cell fixture has 1,001).
    const cell = await preview(
      session,
      workspaceId,
      "cell.csv",
      Buffer.from(`id,note\n1,${"x".repeat(1000)}\n`),
    );
    expect(cell.rows[0]?.[1]).toHaveLength(1000);

    // Exactly 10 MiB, then one byte more: lines of 903 bytes, the last one trimmed to fit.
    const head = "text,n\n";
    const line = `${"y".repeat(900)},1\n`;
    const full = Math.floor((UPLOAD_MAX_BYTES - head.length) / line.length);
    const rest = UPLOAD_MAX_BYTES - head.length - full * line.length;
    const exact = `${head}${line.repeat(full)}${"z".repeat(rest - 3)},1\n`;
    expect(Buffer.byteLength(exact)).toBe(UPLOAD_MAX_BYTES);
    const big = await preview(session, workspaceId, "big.csv", Buffer.from(exact));
    expect(big.rowCount).toBe(full + 1);
    const tooBig = await rejection(session, workspaceId, "big.csv", Buffer.from(`${exact}z`));
    expect(codes(tooBig.report.issues)).toEqual(["file_too_large"]);
  });

  it("rejects unsupported types, quotes that never close, and header-only files", async () => {
    const { session, workspaceId } = await workspace("unreadable");
    const text = Buffer.from("a,b\n1,2\n");
    for (const name of ["data.txt", "data", "data.xlsm"]) {
      const body = await rejection(session, workspaceId, name, text);
      expect(codes(body.report.issues), name).toEqual(["unsupported_type"]);
    }
    // JSON and Excel are refused plainly until their parsers exist.
    expect(codes((await rejection(session, workspaceId, "data.json", text)).report.issues)).toEqual(
      ["unsupported_type"],
    );
    const quote = await rejection(
      session,
      workspaceId,
      "quote.csv",
      Buffer.from('a,b\n1,"open\n2,3\n'),
    );
    expect(codes(quote.report.issues)).toEqual(["unparseable"]);
    const headerOnly = await rejection(session, workspaceId, "head.csv", Buffer.from("a,b\n"));
    expect(codes(headerOnly.report.issues)).toEqual(["no_rows"]);
    const latin1 = await rejection(
      session,
      workspaceId,
      "latin1.csv",
      Buffer.from([0x63, 0x69, 0x74, 0x79, 0x0a, 0x5a, 0xfc, 0x72, 0x69, 0x63, 0x68, 0x0a]),
    );
    expect(codes(latin1.report.issues)).toEqual(["content_mismatch"]);
  });
});

describe("requests that are not one valid file upload", () => {
  it("answers 400 without storing anything", async () => {
    const { session, workspaceId } = await workspace("malformed");
    const csv = fixture("valid.csv");
    const responses = [
      await upload(session, workspaceId, "valid.csv", csv, { field: "data" }),
      await upload(session, workspaceId, "", csv),
      await upload(session, workspaceId, `${"n".repeat(252)}.csv`, csv),
      await upload(session, workspaceId, "valid.csv", csv, {
        extra: [{ field: "file", fileName: "second.csv", content: "a\n1\n" }],
      }),
      await upload(session, workspaceId, "valid.csv", csv, {
        extra: [{ field: "note", content: "hello" }],
      }),
      await injectWithCsrf(app, {
        method: "POST",
        url: `/api/workspaces/${workspaceId}/datasets/uploads`,
        payload: { file: "a,b\n1,2\n" },
        cookies: { [SESSION_COOKIE]: session },
      }),
    ];
    for (const [index, response] of responses.entries()) {
      expect(response.statusCode, `request ${index}: ${response.body.slice(0, 200)}`).toBe(400);
    }
    expect(await storedFor(workspaceId)).toEqual({ pending: [], reports: [] });
  });

  it("keeps only the file name, without any path", async () => {
    const { session, workspaceId } = await workspace("path");
    const result = await preview(
      session,
      workspaceId,
      "..\\..\\reports/q1.csv",
      fixture("bom.csv"),
    );
    expect(result.fileName).toBe("q1.csv");
  });
});

describe("permissions and limits", () => {
  it("lets only editors and admins of the workspace upload", async () => {
    const { session: admin, workspaceId } = await workspace("perm");
    const viewer = await register("perm-viewer");
    const editor = await register("perm-editor");
    const outsider = await register("perm-outsider");
    await db.membership.createMany({
      data: [
        { workspaceId, userId: viewer.userId, role: "viewer" },
        { workspaceId, userId: editor.userId, role: "editor" },
      ],
    });
    const csv = fixture("bom.csv");
    expect((await upload(null, workspaceId, "bom.csv", csv)).statusCode).toBe(401);
    expect((await upload(viewer.session, workspaceId, "bom.csv", csv)).statusCode).toBe(403);
    expect((await upload(outsider.session, workspaceId, "bom.csv", csv)).statusCode).toBe(404);
    expect((await upload(editor.session, randomUUID(), "bom.csv", csv)).statusCode).toBe(404);
    expect(await storedFor(workspaceId)).toEqual({ pending: [], reports: [] });

    expect((await upload(editor.session, workspaceId, "bom.csv", csv)).statusCode).toBe(201);
    expect((await upload(admin, workspaceId, "bom.csv", csv)).statusCode).toBe(201);
  });

  it("allows 10 uploads per user, then answers 429, without affecting other users", async () => {
    const first = await workspace("limit-a", limitedApp);
    const second = await workspace("limit-b", limitedApp);
    const csv = Buffer.from("a\n1\n");
    const send = (who: { session: string; workspaceId: string }) =>
      upload(who.session, who.workspaceId, "a.csv", csv, undefined, limitedApp);

    for (let i = 0; i < 10; i += 1) expect((await send(first)).statusCode).toBe(201);
    const over = await send(first);
    expect(over.statusCode).toBe(429);
    expect(over.json()).toMatchObject({ error: "rate_limited" });
    // The limit is per user: another user of the same server is unaffected.
    expect((await send(second)).statusCode).toBe(201);
    expect((await storedFor(first.workspaceId)).pending).toHaveLength(10);
  });
});

describe("type inference", () => {
  it("suggests a type 90% of the sampled values fit and keeps leading zeros as text", () => {
    const column = (values: (string | null)[]) => inferColumnType(values);
    expect(column(["1", "2.5", "-3", "4e2", null, "6", "7", "8", "9", "10"])).toBe("number");
    expect(column(["1", "2", "3", "4", "5", "6", "7", "8", "x", "y"])).toBe("string");
    expect(column(["1", "2", "3", "4", "5", "6", "7", "8", "9", "x"])).toBe("number");
    expect(column(["007", "012", "123"])).toBe("string");
    expect(column(["TRUE", "false", "True"])).toBe("boolean");
    expect(column(["2024-02-29", "12/31/2024", "31/12/2024"])).toBe("date");
    expect(column(["2023-02-29", "31/02/2024", "2024-13-01"])).toBe("string");
    // Date-only values: a date and time stays text.
    expect(column(["2024-03-01T10:15:00Z", "2024-03-02T10:15:00Z"])).toBe("string");
    expect(column([null, null])).toBe("string");
  });

  it("samples only the first 1,000 non-empty values", () => {
    const values = [...Array.from({ length: 1000 }, (_, i) => String(i)), ...Array(500).fill("x")];
    expect(inferColumnType(values)).toBe("number");
  });
});
