import type { VersionCreatedPayload } from "@livecolab/shared";
import type { Prisma } from "../generated/prisma/client.js";

/** What is about to change: a dataset's data (an import or API refresh), or the dataset a chart uses. */
export interface DatasetReplace {
  /** The dataset whose current revision the charts show until the change commits. */
  datasetId: string;
  /** The charts that must be checkpointed: every chart bound to the dataset, or the one switching. */
  chartIds: string[];
  reason: "import" | "refresh" | "switch";
}

/**
 * Called inside the transaction that replaces a dataset's data or switches a chart's dataset,
 * after the dataset is locked (and, in a switch, the chart) and before anything changes, so a
 * checkpoint taken here records each chart as it was (AC-COL-03-3, AC-DATA-04-4). A throw rolls
 * the whole change back. Returns the versions it saved, for `chart:version_created` after commit.
 * The app uses `forceVersions` (versions/model.ts); tests may pass their own to see the calls.
 */
export type BeforeDatasetReplace = (
  tx: Prisma.TransactionClient,
  change: DatasetReplace,
) => Promise<VersionCreatedPayload[]>;
