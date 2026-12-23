import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shareLinkCreatedResponseSchema, shareLinkResponseSchema } from "@livecolab/shared";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { createDb } from "../db.js";
import { NO_AUTH_RATE_LIMITS, TEST_APP_ORIGIN, injectWithCsrf } from "../test/http.js";
import { uploadHelpers } from "../test/uploads.js";
import { frameAncestors } from "./embedPage.js";

// Which sites may frame an embed (V-COL-06-1, V-SEC-04-1, PRD D63).

const db = createDb(process.env.DATABASE_URL ?? "");
const webDistDir = await mkdtemp(join(tmpdir(), "livecolab-embed-"));
await writeFile(join(webDistDir, "index.html"), "<!doctype html><title>page</title>");
const app = await buildApp({
  appOrigin: TEST_APP_ORIGIN,
  db,
  authRateLimits: NO_AUTH_RATE_LIMITS,
  webDistDir,
});
const { workspace } = uploadHelpers(app, db);

afterAll(async () => {
  await app.close();
  await db.$disconnect();
  await rm(webDistDir, { recursive: true });
});

const A = "https://a.example";
const B = "https://b.example:8443";

async function scene(title: string) {
  const { session, workspaceId } = await workspace("embeds");
  const cookies = { [SESSION_COOKIE]: session };
  const call = (method: "POST" | "PATCH" | "DELETE", url: string, payload?: object) =>
    injectWithCsrf(app, { method, url, cookies, ...(payload && { payload }) });
  const made = await call("POST", `/api/workspaces/${workspaceId}/charts`, { type: "bar", title });
  const chartId = made.json<{ chart: { id: string } }>().chart.id;
  const post = (body: object) =>
    call("POST", `/api/charts/${chartId}/share-links`, { audience: "public", ...body });
  const create = async (body: object) => {
    const response = await post(body);
    expect(response.statusCode, response.body).toBe(201);
    const { link, url, snippet } = shareLinkCreatedResponseSchema.parse(response.json());
    return { link, url, snippet, path: new URL(url).pathname };
  };
  return { call, post, create };
}

const page = (url: string) => app.inject({ method: "GET", url });
async function framers(url: string) {
  const csp = String((await page(url)).headers["content-security-policy"]);
  return csp.split(";").filter((directive) => directive.includes("frame-ancestors"));
}

describe("the embed page", () => {
  it("may be framed by exactly the embed's sites, and is otherwise as strict", async () => {
    const s = await scene('Q1 "net" <b>');
    const { link, url, snippet, path } = await s.create({
      type: "embed",
      allowedOrigins: [`${A}/`, B],
    });
    expect(link.allowedOrigins).toEqual([A, B]);
    expect(snippet).toContain(`<iframe src="${url}" title="Q1 &quot;net&quot; &lt;b&gt;"`);

    const response = await page(path);
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("<title>page</title>");
    expect(await framers(path)).toEqual([`frame-ancestors ${A} ${B}`]);
    const { headers } = response;
    expect(headers).toMatchObject({
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "cross-origin",
    });
    expect(headers["x-frame-options"]).toBeUndefined();
    const other = await page("/signin");
    const policy = (csp: unknown) => String(csp).replace(/frame-ancestors [^;]*/, "");
    expect(policy(headers["content-security-policy"])).toBe(
      policy(other.headers["content-security-policy"]),
    );
  });

  it("is the only page others may frame", async () => {
    const s = await scene("others");
    const shared = await s.create({ type: "link" });
    const { path } = await s.create({ type: "embed", allowedOrigins: [A] });
    const token = path.split("/").at(-1) ?? "";
    const nobody = ["/", "/signin", "/w", shared.path, `/s/${token}`, "/embed/", "/embed/short"];
    // Neither an unknown token nor a share link's token opens an embed.
    nobody.push(`/embed/${"x".repeat(43)}`, shared.path.replace("/s/", "/embed/"));
    nobody.push(`${path}/x`, "/api/auth/csrf", `/api/public/${token}/chart`);
    for (const url of nobody) {
      expect(await framers(url), url).toEqual(["frame-ancestors 'none'"]);
      expect((await page(url)).headers["x-frame-options"], url).toBe("SAMEORIGIN");
    }
  });

  it("allows any site only when an admin confirmed it", async () => {
    const s = await scene("any");
    const refused = await s.post({ type: "embed", allowedOrigins: ["*"] });
    expect([refused.statusCode, refused.json()]).toEqual([
      400,
      {
        error: "invalid_input",
        fields: { confirmAnyOrigin: "Confirm that any website may show this chart." },
      },
    ]);
    const any = await s.create({ type: "embed", allowedOrigins: ["*"], confirmAnyOrigin: true });
    expect(await framers(any.path)).toEqual(["frame-ancestors *"]);
  });

  it("refuses sites that are not origins, and never writes one into the header", async () => {
    const s = await scene("invalid");
    for (const origin of ["https://a.example; script-src *", "https://*.a.example", "a.example"]) {
      const response = await s.post({ type: "embed", allowedOrigins: [A, origin] });
      expect(response.statusCode, origin).toBe(400);
      expect(Object.keys(response.json<{ fields: object }>().fields)).toEqual(["allowedOrigins"]);
    }
    // Even if one got into the database.
    expect(frameAncestors([A, "https://b.example; script-src *"])).toBe(`frame-ancestors ${A}`);
    for (const stored of [[], ["https://x.example;"], ["'self'"]]) {
      expect(frameAncestors(stored)).toBe("frame-ancestors 'none'");
    }
    expect(frameAncestors(["*", A])).toBe(`frame-ancestors ${A}`);
  });
});

describe("changing an embed's sites", () => {
  it("applies from the next load, with the same address", async () => {
    const s = await scene("change");
    const { link, path } = await s.create({ type: "embed", allowedOrigins: [A] });
    const url = `/api/share-links/${link.id}`;
    const changed = await s.call("PATCH", url, { allowedOrigins: [B] });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(shareLinkResponseSchema.parse(changed.json()).link).toEqual({
      ...link,
      allowedOrigins: [B],
    });
    expect(await framers(path)).toEqual([`frame-ancestors ${B}`]);
    for (const body of [{ allowedOrigins: ["*"] }, { allowedOrigins: [] }, {}, { name: "x" }]) {
      expect((await s.call("PATCH", url, body)).statusCode).toBe(400);
    }
    expect(await framers(path)).toEqual([`frame-ancestors ${B}`]);
  });

  it("is only for embeds that still work; an ended one can still say so in its frame", async () => {
    const s = await scene("ended");
    const shared = await s.create({ type: "link" });
    const { link, path } = await s.create({ type: "embed", allowedOrigins: [A] });
    await s.call("DELETE", `/api/share-links/${link.id}`);
    for (const id of [shared.link.id, link.id]) {
      const response = await s.call("PATCH", `/api/share-links/${id}`, { allowedOrigins: [B] });
      expect(response.statusCode).toBe(409);
    }
    expect(await framers(path)).toEqual([`frame-ancestors ${A}`]);
    const token = path.split("/").at(-1);
    expect((await page(`/api/public/${token}/chart`)).statusCode).toBe(404);
  });
});
