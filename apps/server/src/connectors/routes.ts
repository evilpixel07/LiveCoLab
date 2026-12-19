import { randomUUID } from "node:crypto";
import {
  API_SOURCE_CREATE_RATE_LIMIT,
  apiSourceCreateBodySchema,
  type ApiSourceCreated,
  type ApiSourceStatus,
  type DatasetColumn,
  type WorkspaceResource,
} from "@livecolab/shared";
import type { FastifyInstance } from "fastify";
import type { z } from "zod";
import { fieldErrors } from "../auth/routes.js";
import type { Db } from "../db.js";
import { positionKey } from "../datasets/rows.js";
import { writeDatasetSnapshot } from "../datasets/snapshots.js";
import type { Prisma } from "../generated/prisma/client.js";
import { userTokenBuckets } from "../ops/pipeline.js";
import { authorize, permissionGuard, workspaceLoader } from "../permissions/guard.js";
import { Refused } from "../refused.js";
import { DEFAULT_FETCH_LIMITS, type FetchLimits, type ProviderFailure } from "./fetch.js";
import { loadProviderTable } from "./load.js";
import { latestDate, type ProviderRegistry, type ProviderTable } from "./providers.js";
import { PROVIDERS } from "./registry.js";
import { fetchedResults, SOURCE_STATUS_SELECT, sourceStatus } from "./status.js";

const FORBIDDEN = { error: "forbidden" } as const;
const INSERT_BATCH = 1000;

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
}

/** A provider that could not be read is 502; a valid answer without rates is 422 (D47). */
export function failureStatus(failure: ProviderFailure): 422 | 502 {
  return failure.code === "no_rates" ? 422 : 502;
}

export function failureBody(failure: ProviderFailure) {
  return {
    error: failure.code === "no_rates" ? ("no_rates" as const) : ("provider_failed" as const),
    ...failure,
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

async function insertTableRows(
  tx: Prisma.TransactionClient,
  datasetId: string,
  columns: readonly DatasetColumn[],
  rows: ProviderTable["rows"],
): Promise<void> {
  for (let start = 0; start < rows.length; start += INSERT_BATCH) {
    const batch = rows.slice(start, start + INSERT_BATCH).map((row, offset) => {
      const data: Record<string, string | number | boolean | null> = {};
      columns.forEach((column, index) => {
        data[column.id] = row[index] ?? null;
      });
      return { datasetId, rowId: randomUUID(), position: positionKey(start + offset), data };
    });
    await tx.datasetRow.createMany({ data: batch });
  }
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
}: ApiSourceRoutesOptions) {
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
        const columns: DatasetColumn[] = table.columns.map((column) => ({
          id: randomUUID(),
          name: column.name,
          type: column.type,
          ...(column.unit === undefined ? {} : { unit: column.unit }),
        }));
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
            await insertTableRows(tx, dataset.id, columns, table.rows);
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
  };
}
