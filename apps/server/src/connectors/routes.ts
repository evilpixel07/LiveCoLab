import {
  API_REFRESH_INTERVAL_MS,
  API_SOURCE_CREATE_RATE_LIMIT,
  apiSourceCreateBodySchema,
  type ApiSourceCreated,
  type ApiSourceStatus,
  type DatasetResource,
  type WorkspaceResource,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import type { Db } from "../db.js";
import type { BeforeDatasetReplace } from "../datasets/replaceHook.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import { userTokenBuckets } from "../ops/pipeline.js";
import {
  authorize,
  permissionGuard,
  workspaceLoader,
  type ResourceLoader,
} from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { DEFAULT_FETCH_LIMITS, failureBody, failureStatus, type FetchLimits } from "./fetch.js";
import { loadProviderTable } from "./load.js";
import { latestDate, type ProviderRegistry } from "./providers.js";
import { refreshApiSource } from "./refresh.js";
import { PROVIDERS } from "./registry.js";
import { columnsWithIds, insertRows, rowsWithIds } from "./rows.js";
import { fetchedResults, SOURCE_STATUS_SELECT, sourceStatus } from "./status.js";

const FORBIDDEN = { error: "forbidden" } as const;
/** Writing up to 50,000 rows and their snapshot, as an import does (see `CONFIRM_TRANSACTION_LIMITS`). */
const CREATE_TRANSACTION_LIMITS = { maxWait: 10_000, timeout: 120_000 } as const;

export interface ApiSourceRoutesOptions {
  db: Db;
  /** The providers to call. Default: `PROVIDERS`. Tests pass providers on a local mock server. */
  providers?: ProviderRegistry;
  /** Default: `DEFAULT_FETCH_LIMITS` (10 s, 5 MB, 3 redirects). */
  fetchLimits?: FetchLimits;
  /** Sources created per user. Default: `API_SOURCE_CREATE_RATE_LIMIT` (20 an hour). */
  createLimit?: { burst: number; perSecond: number };
  /** How long after a source was last fetched it can be refreshed. Default: 30 s. */
  refreshIntervalMs?: number;
  beforeDatasetReplace: BeforeDatasetReplace;
}

const refreshParamsSchema = z.strictObject({ datasetId: z.uuid() });

/** Loads the API dataset named by `:datasetId`, with its stored workspace. */
function apiDatasetLoader(db: Db): ResourceLoader<DatasetResource> {
  return async (request) => {
    const params = refreshParamsSchema.safeParse(request.params);
    if (!params.success) return null;
    const source = await db.apiSource.findUnique({
      where: { datasetId: params.data.datasetId },
      select: { datasetId: true, dataset: { select: { workspaceId: true } } },
    });
    if (source === null) return null;
    const { datasetId, dataset } = source;
    return { kind: "dataset", workspaceId: dataset.workspaceId, datasetId };
  };
}

/** Field errors for the provider's parameters, keyed `params.<path>`. */
function paramErrors(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = ["params", ...issue.path.map(String)].join(".");
    fields[path] ??=
      issue.code === "unrecognized_keys"
        ? `Unexpected fields: ${issue.keys.join(", ")}.`
        : issue.message;
  }
  return fields;
}

/**
 * `POST /api/workspaces/:id/api-sources` (ARCHITECTURE.md sections 9 and 11.3): creates a
 * read-only dataset from a public API. The body names a provider from the registry and its
 * parameters; any other field, such as a URL, is refused (SEC-10), and so are parameters the
 * provider's schema refuses, with field errors and no outbound call. Permission is checked
 * before anything is fetched and again inside the transaction. The provider's data comes through
 * the shared cache; a provider failure answers 502 `provider_failed`, a valid answer without any
 * rates 422 `no_rates` (D47), and either creates nothing.
 */
export function apiSourceRoutes({
  db,
  providers = PROVIDERS,
  fetchLimits = DEFAULT_FETCH_LIMITS,
  createLimit = API_SOURCE_CREATE_RATE_LIMIT,
  refreshIntervalMs = API_REFRESH_INTERVAL_MS,
  beforeDatasetReplace,
}: ApiSourceRoutesOptions) {
  const refreshSource = permissionGuard(db, "apiSource.refresh", apiDatasetLoader(db));
  const createSource = permissionGuard(db, "apiSource.create", workspaceLoader(db));
  const allowCreate = userTokenBuckets(createLimit);

  return async function apiSourcePlugin(app: FastifyInstance): Promise<void> {
    app.post(
      "/workspaces/:id/api-sources",
      { preHandler: createSource.preHandler },
      async (request, reply) => {
        const { session, resource } = createSource.access(request);
        const userId = session.user.id;
        const body = apiSourceCreateBodySchema.safeParse(request.body);
        if (!body.success) {
          return reply.code(400).send({ error: "invalid_input", fields: fieldErrors(body.error) });
        }
        const provider = providers[body.data.provider];
        if (provider === undefined) {
          return reply.code(400).send({
            error: "invalid_input",
            fields: { provider: "This provider is not available yet." },
          });
        }
        const params = provider.parseParams(body.data.params);
        if (!params.success) {
          return reply
            .code(400)
            .send({ error: "invalid_input", fields: paramErrors(params.error) });
        }
        if (!allowCreate(userId)) {
          return reply.code(429).send({
            error: "rate_limited",
            message: "You’ve added too many API sources in the last hour. Try again later.",
          });
        }

        const loaded = await loadProviderTable(db, provider, params.data, { limits: fetchLimits });
        if (!loaded.ok) {
          request.log.info(
            { provider: provider.name, code: loaded.failure.code, status: loaded.failure.status },
            "api source: provider request failed",
          );
          return reply.code(failureStatus(loaded.failure)).send(failureBody(loaded.failure));
        }

        const { table, fromCache, fetchedAt } = loaded;
        const { workspaceId } = resource;
        const name = body.data.name ?? provider.defaultName(params.data);
        const columns = columnsWithIds(table.columns);
        const shape = provider.shape(params.data);
        let created: Pick<ApiSourceCreated, "dataset"> & { source: ApiSourceStatus };
        try {
          created = await db.$transaction(async (tx) => {
            // Checked again inside the transaction, so a role change that commits after the
            // guard's check cannot let a former editor create a source.
            const workspace: WorkspaceResource = { kind: "workspace", workspaceId };
            if (!(await authorize(tx, userId, "apiSource.create", workspace)).ok) {
              throw new Refused(403, FORBIDDEN);
            }
            const dataset = await tx.dataset.create({
              data: {
                workspaceId,
                name,
                columns: columns as unknown as Prisma.InputJsonValue,
                sourceType: provider.name,
                readOnly: true,
                rowCount: table.rows.length,
              },
              select: { id: true, name: true, revision: true, rowCount: true },
            });
            await insertRows(tx, dataset.id, rowsWithIds(columns, table.rows));
            await writeDatasetSnapshot(tx, dataset.id, "created");
            const source = await tx.apiSource.create({
              data: {
                datasetId: dataset.id,
                provider: provider.name,
                params: params.data as Prisma.InputJsonValue,
                shape,
                lastSuccessAt: fetchedAt,
                lastAttemptAt: fetchedAt,
                ...fetchedResults(latestDate(table), table.missing),
              },
              select: SOURCE_STATUS_SELECT,
            });
            return { dataset: { ...dataset, columns }, source: sourceStatus(source) };
          }, CREATE_TRANSACTION_LIMITS);
        } catch (err) {
          if (err instanceof Refused) return reply.code(err.status).send(err.body);
          throw err;
        }

        const answer: ApiSourceCreated = {
          dataset: created.dataset,
          source: { ...created.source, params: params.data, shape, fromCache },
        };
        return reply.code(201).send(answer);
      },
    );

    // Manual refresh (ARCHITECTURE.md section 11.4): see `refreshApiSource`. It takes no input
    // beyond the dataset's ID; the stored parameters are used.
    app.post(
      "/api-sources/:datasetId/refresh",
      { preHandler: refreshSource.preHandler },
      async (request, reply) => {
        const { session, resource } = refreshSource.access(request);
        const answer = await refreshApiSource(
          { app, db, providers, fetchLimits, refreshIntervalMs, beforeDatasetReplace },
          resource,
          session.user.id,
          // Checked again before the new data is written, like every other dataset write.
          async (tx) => (await authorize(tx, session.user.id, "apiSource.refresh", resource)).ok,
        );
        if (answer.status === 429) reply.header("retry-after", answer.body.retryAfterSeconds);
        return reply.code(answer.status).send(answer.body);
      },
    );
  };
}
