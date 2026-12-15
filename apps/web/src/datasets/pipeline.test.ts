import { randomUUID } from "node:crypto";
import type { PipelineStep } from "@livecolab/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCsrfToken } from "../lib/api";
import { loadDatasetRows, savePipeline } from "./pipeline";

const datasetId = randomUUID();
const region = randomUUID();

type Reply = { status: number; body: unknown };

/** A fake server: a CSRF token, then the queued replies in order; records each request. */
function fakeServer(...replies: Reply[]) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/auth/csrf") return Response.json({ token: "t" });
      requests.push({
        method: init?.method ?? "GET",
        path,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      const reply = replies.shift() ?? { status: 500, body: null };
      return Response.json(reply.body, { status: reply.status });
    }),
  );
  return requests;
}

beforeEach(() => clearCsrfToken());
afterEach(() => vi.unstubAllGlobals());

const filterStep = (value: string): PipelineStep => ({
  type: "filter",
  id: randomUUID(),
  condition: { columnId: region, op: "eq", value },
});

describe("savePipeline", () => {
  it("keeps the unsaved steps when someone saved first, with the latest ones to review", async () => {
    const draft = [filterStep("North")];
    const theirs = [filterStep("South")];
    const requests = fakeServer({
      status: 409,
      body: {
        error: "pipeline_changed",
        message: "Someone saved other steps first. Review them and try again.",
        pipeline: theirs,
        pipelineVersion: 4,
      },
    });
    const sent = structuredClone(draft);

    const result = await savePipeline(datasetId, draft, 3);
    expect(requests).toEqual([
      {
        method: "PUT",
        path: `/api/datasets/${datasetId}/pipeline`,
        body: { steps: sent, basePipelineVersion: 3 },
      },
    ]);
    expect(result).toEqual({
      kind: "changed",
      draft: sent,
      latest: { pipeline: theirs, pipelineVersion: 4 },
    });
    // The draft is the user's own, unchanged: saving it again from the latest version works.
    expect(draft).toEqual(sent);
  });

  it("keeps the draft when its steps cannot run or the request fails, and reports a save", async () => {
    const draft = [filterStep("North")];
    const step = { stepId: draft[0]?.id ?? "", stepIndex: 0, message: "No such column." };
    fakeServer(
      { status: 400, body: { error: "invalid_pipeline", message: step.message, step } },
      { status: 503, body: { error: "unavailable" } },
      {
        status: 200,
        body: { pipeline: draft, pipelineVersion: 5, datasetRevision: 9, columns: [] },
      },
    );
    expect(await savePipeline(datasetId, draft, 4)).toEqual({ kind: "invalid", draft, step });
    expect(await savePipeline(datasetId, draft, 4)).toEqual({ kind: "failed", draft, status: 503 });
    expect(await savePipeline(datasetId, draft, 4)).toEqual({
      kind: "saved",
      pipeline: draft,
      pipelineVersion: 5,
      datasetRevision: 9,
    });
  });
});

describe("loadDatasetRows", () => {
  it("loads every page at the snapshot's revision, or says the dataset moved on", async () => {
    const requests = fakeServer(
      { status: 200, body: { revision: 2, rows: [{ id: "a", data: {} }], nextCursor: "next" } },
      { status: 200, body: { revision: 2, rows: [{ id: "b", data: {} }], nextCursor: null } },
      { status: 409, body: { error: "revision_changed" } },
    );
    expect(await loadDatasetRows(datasetId, 2)).toEqual({
      ok: true,
      rows: [
        { id: "a", data: {} },
        { id: "b", data: {} },
      ],
    });
    expect(requests.map((r) => r.path)).toEqual([
      `/api/datasets/${datasetId}/rows?limit=1000&revision=2`,
      `/api/datasets/${datasetId}/rows?limit=1000&revision=2&cursor=next`,
    ]);
    expect(await loadDatasetRows(datasetId, 2)).toEqual({ ok: false, reason: "changed" });
  });
});
