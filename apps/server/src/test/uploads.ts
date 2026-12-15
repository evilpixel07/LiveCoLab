import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  uploadPreviewResponseSchema,
  uploadRejectedResponseSchema,
  type ImportIssue,
} from "@livecolab/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import { SESSION_COOKIE } from "../auth/session.js";
import type { Db } from "../db.js";
import { cookieValue, injectWithCsrf, multipartFile } from "./http.js";

/** A file from `src/import/fixtures`. */
export const fixture = (name: string) =>
  readFileSync(new URL(`../import/fixtures/${name}`, import.meta.url));

export const codes = (issues: ImportIssue[]) => issues.map((issue) => issue.code);

type UploadOptions = Parameters<typeof multipartFile>[2];

/** Signs up users, creates workspaces, and sends uploads to `app`, checking the answers. */
export function uploadHelpers(app: FastifyInstance, db: Db) {
  async function register(label: string) {
    const response = await injectWithCsrf(app, {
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
  async function workspace(label: string) {
    const owner = await register(label);
    const created = await injectWithCsrf(app, {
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
    options?: UploadOptions,
  ): Promise<LightMyRequestResponse> {
    const body = multipartFile(fileName, content, options);
    return injectWithCsrf(app, {
      method: "POST",
      url: `/api/workspaces/${workspaceId}/datasets/uploads`,
      payload: body.payload,
      headers: body.headers,
      ...(session === null ? {} : { cookies: { [SESSION_COOKIE]: session } }),
    });
  }

  /** Uploads a file (a fixture by default) and expects a 201 preview. */
  async function preview(
    session: string,
    workspaceId: string,
    fileName: string,
    content?: Buffer,
    options?: UploadOptions,
  ) {
    const response = await upload(
      session,
      workspaceId,
      fileName,
      content ?? fixture(fileName),
      options,
    );
    expect(response.statusCode, response.body.slice(0, 300)).toBe(201);
    return uploadPreviewResponseSchema.parse(response.json()).upload;
  }

  /** Uploads a file (a fixture by default) and expects a 422 rejection with its report. */
  async function rejection(
    session: string,
    workspaceId: string,
    fileName: string,
    content?: Buffer,
    options?: UploadOptions,
  ) {
    const response = await upload(
      session,
      workspaceId,
      fileName,
      content ?? fixture(fileName),
      options,
    );
    expect(response.statusCode, response.body.slice(0, 300)).toBe(422);
    return uploadRejectedResponseSchema.parse(response.json());
  }

  /** What uploads stored for a workspace: pending uploads and import reports. */
  async function storedFor(workspaceId: string) {
    const [pending, reports] = await Promise.all([
      db.pendingUpload.findMany({ where: { workspaceId } }),
      db.importReport.findMany({ where: { workspaceId } }),
    ]);
    return { pending, reports };
  }

  return { register, workspace, upload, preview, rejection, storedFor };
}
