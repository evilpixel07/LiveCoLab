import { apiRefreshFailedSchema, type ApiSourceStatus } from "@livecolab/shared";
import { useState, type ReactNode } from "react";
import { useAuth } from "../auth/AuthContext";
import { AlertIcon, RefreshIcon } from "../components/icons";
import { postJson, serverMessage } from "../lib/api";
import { parseRefreshed, refreshPath, SOURCE_LABELS } from "./api";
import { latestDateText, missingText, PERIOD_DATES_NOTE } from "./source";

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function Time({ iso }: { iso: string }) {
  return <time dateTime={iso}>{timeFormat.format(new Date(iso))}</time>;
}

/**
 * Where an API dataset comes from and how fresh it is (AC-DATA-07-1, 07-2): when it was last
 * checked, how current its data is, and the currencies without rates, for everyone;
 * editors also get Refresh. After a failed refresh everyone sees "Refresh failed" with the reason
 * over the data of the last successful refresh, and editors get Retry.
 */
export function SourceStatus({
  datasetId,
  source,
  canRefresh,
  blockedReason = null,
  explainDates = false,
  onRefreshed,
  onFailed,
  actions,
}: {
  datasetId: string;
  source: ApiSourceStatus;
  canRefresh: boolean;
  /** Why Refresh is not available right now, such as unsaved steps. */
  blockedReason?: string | null;
  /** Says why a weekly or monthly date can be before the start date. */
  explainDates?: boolean;
  onRefreshed?: () => void;
  /** The source as the server recorded the failure. Charts get it over the socket instead. */
  onFailed?: (source: ApiSourceStatus) => void;
  actions?: ReactNode;
}) {
  const { setUser } = useAuth();
  const [busy, setBusy] = useState(false);
  // A refusal that is only this editor's, such as refreshing again too soon.
  const [refusal, setRefusal] = useState<string | null>(null);
  // The check that found no new data, by its time, so the note goes when a later one does.
  const [unchangedAt, setUnchangedAt] = useState<string | null>(null);

  async function refresh() {
    if (busy || blockedReason !== null) return;
    setBusy(true);
    setRefusal(null);
    try {
      const { status, body } = await postJson(refreshPath(datasetId));
      const failed = apiRefreshFailedSchema.safeParse(body).data;
      const refreshed = status === 200 ? parseRefreshed(body) : null;
      if (status === 401) setUser(null);
      else if (refreshed !== null) {
        setUnchangedAt(refreshed.changed ? null : refreshed.source.lastSuccessAt);
        onRefreshed?.();
      } else if (failed !== undefined) onFailed?.(failed.source);
      else if (status === 403) setRefusal("You can no longer refresh this dataset.");
      else setRefusal(serverMessage(body, "Could not refresh the data. Try again."));
    } catch {
      setRefusal("Could not reach the server. Check your connection and try again.");
    }
    setBusy(false);
  }

  const latest = latestDateText(source);
  const button = canRefresh ? (
    <button
      type="button"
      className="button"
      aria-disabled={busy || blockedReason !== null || undefined}
      onClick={() => void refresh()}
    >
      <RefreshIcon small />
      {busy ? "Refreshing…" : source.lastError === null ? "Refresh" : "Retry"}
    </button>
  ) : null;

  return (
    <section className="source-status" aria-label="Data source">
      <div className="source-status-line">
        <span className={`source-label source-${source.provider}`}>
          {SOURCE_LABELS[source.provider]}
        </span>
        <p className="meta tabular-nums" role="status">
          {source.lastSuccessAt === null ? null : (
            <>
              Last successful refresh: <Time iso={source.lastSuccessAt} />.
            </>
          )}
          {latest === null ? null : ` ${latest}.`}
          {unchangedAt !== null && unchangedAt === source.lastSuccessAt
            ? " The provider had no new data."
            : null}
        </p>
        <div className="datasets-actions">
          {button}
          {actions}
        </div>
      </div>
      {source.lastError === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>
            <strong>Refresh failed.</strong> {source.lastError}
            {source.lastSuccessAt === null
              ? null
              : " Still showing the data from the last successful refresh."}
          </p>
        </div>
      )}
      {refusal === null ? null : (
        <div className="notice-warning" role="alert">
          <AlertIcon />
          <p>{refusal}</p>
        </div>
      )}
      {source.missing.length === 0 ? null : (
        <div className="notice-warning">
          <AlertIcon />
          <p>{missingText(source.missing)}</p>
        </div>
      )}
      {explainDates && source.group !== null ? <p className="meta">{PERIOD_DATES_NOTE}</p> : null}
      {canRefresh && blockedReason !== null ? <p className="meta">{blockedReason}</p> : null}
    </section>
  );
}
