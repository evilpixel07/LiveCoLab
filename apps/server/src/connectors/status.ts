import { FRANKFURTER_GROUPS, type ApiProviderName, type ApiSourceStatus } from "@livecolab/shared";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client.js";

/** The stored columns an `ApiSourceStatus` is made from. */
export const SOURCE_STATUS_SELECT = {
  provider: true,
  params: true,
  lastSuccessAt: true,
  lastError: true,
  latestDate: true,
  missing: true,
} satisfies Prisma.ApiSourceSelect;

const groupSchema = z.object({ group: z.enum(FRANKFURTER_GROUPS) });

/** A stored source as its readers see it: never the parameters or the credential. */
export function sourceStatus(source: {
  provider: ApiProviderName;
  params: unknown;
  lastSuccessAt: Date | null;
  lastError: string | null;
  latestDate: Date | null;
  missing: string[];
}): ApiSourceStatus {
  return {
    provider: source.provider,
    group: groupSchema.safeParse(source.params).data?.group ?? null,
    lastSuccessAt: source.lastSuccessAt?.toISOString() ?? null,
    lastError: source.lastError,
    latestDate: source.latestDate?.toISOString().slice(0, 10) ?? null,
    missing: source.missing,
  };
}

/** What a successful fetch stores about itself: the last date with values and missing series. */
export function fetchedResults(latest: string | null, missing: string[] | undefined) {
  return {
    latestDate: latest === null ? null : new Date(`${latest}T00:00:00Z`),
    missing: missing ?? [],
  };
}
