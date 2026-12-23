import { VERSION_LABEL_MAX_LENGTH, versionSaveBodySchema } from "@livecolab/shared";
import { useId, useState, type FormEvent } from "react";
import { EmptyState, FailedState, FeedbackLine, LoadingSkeleton } from "../components/states";
import type { Feedback } from "../components/states";
import { KIND_LABELS, peopleText, summaryText, versionTime, type VersionsView } from "./versions";

// The History inspector (COL-03, DESIGN.md "Version history"): saving a named version, and every
// version, newest first; selecting one previews it for this viewer only.

/** Saves the chart as it is now under a name. */
function SaveVersion({
  onSave,
  waiting,
}: {
  onSave: (label: string) => Promise<string | null>;
  /** Edits made here are not saved yet, so a version would miss them. */
  waiting: boolean;
}) {
  const id = useId();
  const hintId = useId();
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || waiting) return;
    const parsed = versionSaveBodySchema.safeParse({ label });
    if (!parsed.success) {
      const text = parsed.error.issues[0]?.message ?? "Enter a name for this version.";
      setFeedback({ kind: "error", text });
      return;
    }
    setBusy(true);
    const error = await onSave(parsed.data.label);
    setBusy(false);
    if (error === null) setLabel("");
    setFeedback(
      error === null
        ? { kind: "saved", text: `Saved “${parsed.data.label}”.` }
        : { kind: "error", text: error },
    );
  }
  return (
    <form className="version-save" aria-label="Save a version" onSubmit={(e) => void submit(e)}>
      <div className="field">
        <label className="field-label" htmlFor={id}>
          Version name
        </label>
        <input
          id={id}
          className="field-input"
          value={label}
          maxLength={VERSION_LABEL_MAX_LENGTH}
          aria-describedby={hintId}
          autoComplete="off"
          onChange={(event) => setLabel(event.target.value)}
        />
        <span className="meta" id={hintId}>
          {waiting
            ? "You can save a version once your edits are saved."
            : "Saves the current chart and its data. Names can’t be changed later."}
        </span>
      </div>
      <button type="submit" className="button" aria-disabled={busy || waiting || undefined}>
        Save version
      </button>
      <FeedbackLine feedback={feedback} />
    </form>
  );
}

export function HistoryPanel({
  view,
  previewing,
  canEdit,
  waiting,
  onPreview,
  onSave,
  onRetry,
  onOlder,
}: {
  view: VersionsView;
  /** The number of the version being previewed. */
  previewing: number | null;
  canEdit: boolean;
  waiting: boolean;
  /** Previews a version, or goes back to the current chart with null. */
  onPreview: (number: number | null) => void;
  onSave: (label: string) => Promise<string | null>;
  onRetry: () => void;
  onOlder: () => void;
}) {
  let list;
  if (view.status === "loading") {
    list = <LoadingSkeleton shape="table" label="Loading the versions" />;
  } else if (view.status === "failed") {
    list = (
      <FailedState title="Could not load the versions" headingLevel={3} onRetry={onRetry}>
        Check your connection and try again.
      </FailedState>
    );
  } else if (view.versions.length === 0) {
    list = (
      <EmptyState title="No versions yet" headingLevel={3}>
        The first version is saved with the next change to this chart.
      </EmptyState>
    );
  } else {
    list = (
      <>
        <ol className="versions" aria-label="Versions, newest first" reversed>
          {view.versions.map((version, index) => {
            const { number, kind, createdAt, summary, restoredFromVersion } = version;
            const label =
              restoredFromVersion === null
                ? version.label
                : `Restored version ${restoredFromVersion}`;
            // Saved for the restore that comes right after it, which may have changed no data.
            const kindLabel =
              kind === "forced" && view.versions[index - 1]?.kind === "restore"
                ? "Before restore"
                : KIND_LABELS[kind];
            const people = peopleText(version);
            const selected = number === previewing;
            return (
              <li key={number}>
                <button
                  type="button"
                  className="version"
                  aria-pressed={selected}
                  onClick={() => onPreview(selected ? null : number)}
                >
                  <span className="version-head">
                    <span className="version-name">
                      {label === null ? `Version ${number}` : `Version ${number}: ${label}`}
                    </span>
                    <span className="version-kind">{kindLabel}</span>
                  </span>
                  <span className="meta">
                    <time dateTime={createdAt}>{versionTime(createdAt)}</time>
                    {people === null ? null : ` · ${people}`}
                  </span>
                  <span>{summaryText(summary)}</span>
                  {selected ? <span className="version-shown">Previewing</span> : null}
                </button>
              </li>
            );
          })}
        </ol>
        {view.older === "failed" ? (
          <p className="meta" role="alert">
            Older versions could not be loaded. Try again.
          </p>
        ) : null}
        {view.more ? (
          <button
            type="button"
            className="button"
            aria-disabled={view.older === "loading" || undefined}
            onClick={onOlder}
          >
            {view.older === "loading" ? "Loading older versions…" : "Show older versions"}
          </button>
        ) : null}
      </>
    );
  }
  return (
    <div className="history-panel">
      {canEdit ? <SaveVersion onSave={onSave} waiting={waiting} /> : null}
      {list}
    </div>
  );
}
