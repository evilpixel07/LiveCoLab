import { randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { SESSION_COOKIE } from "../auth/session.js";
import type { Db } from "../db.js";
import { cookieValue, injectWithCsrf, multipartFile } from "./http.js";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface Person {
  id: string;
  session: string;
}

/** A workspace with one of every kind of resource, made through the API by its admin. */
export interface World {
  admin: Person;
  /** A viewer, for the member routes to act on. */
  memberId: string;
  workspaceId: string;
  chartId: string;
  datasetId: string;
  rowId: string;
  textColumnId: string;
  numberColumnId: string;
  annotationId: string;
  commentId: string;
  inviteId: string;
  inviteToken: string;
  linkId: string;
  linkToken: string;
  uploadId: string;
}

export function call(
  app: FastifyInstance,
  person: Person | null,
  method: Method,
  url: string,
  payload?: object | string,
  headers: Record<string, string> = {},
): Promise<LightMyRequestResponse> {
  const cookies: Record<string, string> =
    person === null ? {} : { [SESSION_COOKIE]: person.session };
  if (method === "GET") return app.inject({ method, url, cookies, headers });
  return injectWithCsrf(app, {
    method,
    url,
    cookies,
    headers,
    ...(payload !== undefined && { payload }),
  });
}

export async function register(app: FastifyInstance, label: string): Promise<Person> {
  const response = await call(app, null, "POST", "/api/auth/register", {
    email: `${label}-${randomUUID()}@example.com`,
    displayName: `${label} tester`,
    password: "a long enough password",
  });
  return {
    id: created<{ user: { id: string } }>(response).user.id,
    session: cookieValue(response, SESSION_COOKIE),
  };
}

function created<T>(response: LightMyRequestResponse): T {
  if (response.statusCode >= 300) {
    throw new Error(`test setup: ${response.statusCode} ${response.body}`);
  }
  return response.json<T>();
}

export async function buildWorld(app: FastifyInstance, db: Db, label: string): Promise<World> {
  const admin = await register(app, label);
  const post = async <T>(url: string, payload: object) =>
    created<T>(await call(app, admin, "POST", url, payload));
  const { workspace } = await post<{ workspace: { id: string } }>("/api/workspaces", {
    name: `${label} workspace`,
  });
  const base = `/api/workspaces/${workspace.id}`;
  const { chart } = await post<{ chart: { id: string; dataset: { id: string } } }>(
    `${base}/charts`,
    { type: "bar" },
  );
  const { dataset } = created<{ dataset: { columns: { id: string; name: string }[] } }>(
    await call(app, admin, "GET", `/api/datasets/${chart.dataset.id}`),
  );
  const column = (name: string) => dataset.columns.find((item) => item.name === name)?.id ?? "";
  const { rows } = created<{ rows: { id: string }[] }>(
    await call(app, admin, "GET", `/api/datasets/${chart.dataset.id}/rows`),
  );
  const rowId = rows[0]?.id ?? "";
  const { annotation } = await post<{
    annotation: { id: string; comments: { id: string }[] };
  }>(`/api/charts/${chart.id}/annotations`, {
    anchor: { kind: "point", rowId, seriesKey: column("Visits") },
    body: "A first comment",
  });
  const invite = await post<{ invite: { id: string }; token: string }>(`${base}/invites`, {
    role: "viewer",
  });
  const link = await post<{ link: { id: string }; url: string }>(
    `/api/charts/${chart.id}/share-links`,
    { type: "link", audience: "public" },
  );
  const file = multipartFile("cities.csv", "City,Size\nOslo,1\nRome,2\n");
  const { upload } = created<{ upload: { id: string } }>(
    await injectWithCsrf(app, {
      method: "POST",
      url: `${base}/datasets/uploads`,
      cookies: { [SESSION_COOKIE]: admin.session },
      ...file,
    }),
  );
  const member = await register(app, `${label}-member`);
  await db.membership.create({
    data: { workspaceId: workspace.id, userId: member.id, role: "viewer" },
  });
  return {
    admin,
    memberId: member.id,
    workspaceId: workspace.id,
    chartId: chart.id,
    datasetId: chart.dataset.id,
    rowId,
    textColumnId: column("Month"),
    numberColumnId: column("Visits"),
    annotationId: annotation.id,
    commentId: annotation.comments[0]?.id ?? "",
    inviteId: invite.invite.id,
    inviteToken: invite.token,
    linkId: link.link.id,
    linkToken: link.url.split("/").at(-1) ?? "",
    uploadId: upload.id,
  };
}

/** The route's URL with each parameter naming a resource of the world. */
export function urlIn(world: World, route: string): string {
  const id = route.startsWith("/api/workspaces/")
    ? world.workspaceId
    : route.startsWith("/api/charts/")
      ? world.chartId
      : route.startsWith("/api/datasets/")
        ? world.datasetId
        : route.startsWith("/api/annotations/")
          ? world.annotationId
          : route.startsWith("/api/comments/")
            ? world.commentId
            : null;
  const values: Record<string, string | null> = {
    ":id": id,
    ":userId": world.memberId,
    ":n": "1",
    ":inviteId": world.inviteId,
    ":linkId": world.linkId,
    ":uploadId": world.uploadId,
    ":datasetId": world.datasetId,
    ":token": route.includes("invites") ? world.inviteToken : world.linkToken,
  };
  return route.replace(/:[A-Za-z]+/g, (name) => {
    const value = values[name] ?? null;
    if (value === null) throw new Error(`No test resource for ${name} of ${route}`);
    return value;
  });
}

/** Everything stored for the workspace that a request could change. */
export async function stored(db: Db, { workspaceId, chartId, datasetId }: World) {
  const where = { workspaceId };
  const orderBy = { id: "asc" } as const;
  const workspace = await db.workspace.findUnique({ where: { id: workspaceId } });
  const memberships = await db.membership.findMany({ where, orderBy });
  const invites = await db.invite.findMany({ where, orderBy });
  const charts = await db.chart.findMany({ where, orderBy });
  const datasets = await db.dataset.findMany({ where, orderBy });
  const rows = await db.datasetRow.findMany({ where: { datasetId }, orderBy: { rowId: "asc" } });
  const access = await db.chartAccess.findMany({ where: { chartId }, orderBy: { userId: "asc" } });
  const annotations = await db.annotation.findMany({ where: { chartId }, orderBy });
  const comments = await db.comment.findMany({ where: { annotation: { chartId } }, orderBy });
  const links = await db.shareLink.findMany({ where: { chartId }, orderBy });
  const versions = await db.chartVersion.count({ where: { chartId } });
  const messages = await db.chatMessage.count({ where });
  const operations = await db.operation.count({ where });
  const uploads = await db.pendingUpload.count({ where });
  return {
    workspace,
    memberships,
    invites,
    charts,
    datasets,
    rows,
    access,
    annotations,
    comments,
    links,
    versions,
    messages,
    operations,
    uploads,
  };
}

/** One well-formed payload for every client event, naming the world's resources. */
export function eventPayloads(world: World): Record<string, Record<string, unknown>> {
  const { chartId, datasetId, rowId, annotationId, commentId, workspaceId } = world;
  return {
    "chart:join": { chartId },
    "chart:leave": { chartId },
    "op:submit": {
      opId: randomUUID(),
      chartId,
      baseRevision: 0,
      kind: "setCell",
      scope: "dataset",
      target: { datasetId, rowId, columnId: world.textColumnId },
      value: "changed",
    },
    "annotation:create": {
      chartId,
      anchor: { kind: "point", rowId, seriesKey: world.numberColumnId },
      body: "Another comment",
    },
    "annotation:update": { annotationId, status: "resolved" },
    "annotation:delete": { annotationId },
    "comment:create": { annotationId, body: "A reply" },
    "comment:update": { commentId, body: "Changed" },
    "comment:delete": { commentId },
    "presence:cursor": { chartId, x: 1, y: 1 },
    "chat:join": { workspaceId },
    "chat:send": { workspaceId, clientMsgId: randomUUID(), body: "Hello" },
  };
}
