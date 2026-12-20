import type { ReactNode } from "react";
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  EyeIcon,
  FilterIcon,
  InboxIcon,
  LockIcon,
  RefreshIcon,
} from "./icons";

// Reusable interface states from the app design brief. Each state pairs its color
// with text and an icon, so no state relies on color alone.

type HeadingLevel = 2 | 3;

function StateBlock({
  icon,
  title,
  headingLevel,
  children,
  actions,
  tone = "neutral",
  role,
}: {
  icon: ReactNode;
  title: string;
  headingLevel: HeadingLevel;
  children?: ReactNode;
  actions?: ReactNode;
  tone?: "neutral" | "danger";
  role?: "alert";
}) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <div className={`state state-${tone}`} role={role}>
      <span className="state-icon">{icon}</span>
      <Heading className="panel-title">{title}</Heading>
      {children === undefined ? null : <div className="state-body">{children}</div>}
      {actions === undefined ? null : <div className="state-actions">{actions}</div>}
    </div>
  );
}

/** Light skeleton shaped like the incoming table or chart panel. */
export function LoadingSkeleton({
  shape,
  label = "Loading",
}: {
  shape: "table" | "chart";
  label?: string;
}) {
  return (
    <div className={`skeleton skeleton-${shape}`} role="status" aria-live="polite">
      <span className="visually-hidden">{label}</span>
      {shape === "table" ? (
        <>
          <span className="skeleton-bar skeleton-header" />
          {[0, 1, 2, 3, 4].map((row) => (
            <span key={row} className="skeleton-bar skeleton-row" />
          ))}
        </>
      ) : (
        <>
          <span className="skeleton-bar skeleton-title" />
          <span className="skeleton-plot">
            {[0, 1, 2, 3, 4, 5].map((bar) => (
              <span key={bar} className="skeleton-bar" />
            ))}
          </span>
        </>
      )}
    </div>
  );
}

/** Explains the immediate next action, such as creating a chart or importing a dataset. */
export function EmptyState({
  title,
  children,
  action,
  headingLevel = 2,
}: {
  title: string;
  children: ReactNode;
  action?: ReactNode;
  headingLevel?: HeadingLevel;
}) {
  return (
    <StateBlock icon={<InboxIcon />} title={title} headingLevel={headingLevel} actions={action}>
      <p>{children}</p>
    </StateBlock>
  );
}

/**
 * Shown when filters hide every row. The filters stay visible; this offers Clear filters, unless
 * the filters are not this person's to clear.
 */
export function NoMatchingRows({
  onClearFilters,
  clearLabel = "Clear filters",
  headingLevel = 3,
}: {
  onClearFilters: (() => void) | null;
  clearLabel?: string;
  headingLevel?: HeadingLevel;
}) {
  return (
    <StateBlock
      icon={<FilterIcon />}
      title="No matching rows"
      headingLevel={headingLevel}
      actions={
        onClearFilters === null ? undefined : (
          <button type="button" className="button" onClick={onClearFilters}>
            {clearLabel}
          </button>
        )
      }
    >
      <p>No rows match the current filters.</p>
    </StateBlock>
  );
}

export type SaveState = "saving" | "saved" | "reconnecting";

const saveStatusText: Record<SaveState, string> = {
  saving: "Saving…",
  saved: "Saved",
  reconnecting: "Reconnecting…",
};

/** Small text-and-icon status shown near the title. */
export function SaveStatus({ state }: { state: SaveState }) {
  const icon =
    state === "saved" ? (
      <CheckIcon small />
    ) : state === "saving" ? (
      <ClockIcon small />
    ) : (
      <RefreshIcon small />
    );
  return (
    <span className={`status-pill status-${state}`} role="status" aria-live="polite">
      {icon}
      <span>{saveStatusText[state]}</span>
    </span>
  );
}

/** Plain-language failure with a retry when one is available. */
export function FailedState({
  title,
  children,
  onRetry,
  headingLevel = 2,
}: {
  title: string;
  children: ReactNode;
  onRetry?: () => void;
  headingLevel?: HeadingLevel;
}) {
  return (
    <StateBlock
      icon={<AlertIcon />}
      title={title}
      headingLevel={headingLevel}
      tone="danger"
      role="alert"
      actions={
        onRetry === undefined ? undefined : (
          <button type="button" className="button button-primary" onClick={onRetry}>
            Retry
          </button>
        )
      }
    >
      <p>{children}</p>
    </StateBlock>
  );
}

/** Labeled view-only state; exploration tools stay available next to it. */
export function ViewOnlyBadge() {
  return (
    <span className="status-pill status-view-only">
      <EyeIcon small />
      <span>View only</span>
    </span>
  );
}

/** The chart is unavailable to the current account; offers any available way forward. */
export function AccessDenied({
  actions,
  headingLevel = 2,
}: {
  actions?: ReactNode;
  headingLevel?: HeadingLevel;
}) {
  return (
    <StateBlock
      icon={<LockIcon />}
      title="This chart isn’t available"
      headingLevel={headingLevel}
      actions={actions}
    >
      <p>It isn’t shared with the account you’re signed in with.</p>
    </StateBlock>
  );
}

/** The outcome of a change the user just made: saved, or why it failed. */
export type Feedback = { kind: "saved" | "error"; text: string } | null;

/**
 * Confirmation or error feedback for a change (DESIGN.md: permission changes). The status line
 * is always rendered, so screen readers announce each confirmation as it appears.
 */
export function FeedbackLine({ feedback }: { feedback: Feedback }) {
  return (
    <>
      <p className="feedback-saved meta" role="status">
        {feedback?.kind === "saved" ? (
          <>
            <CheckIcon small />
            {feedback.text}
          </>
        ) : null}
      </p>
      {feedback?.kind === "error" ? (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{feedback.text}</p>
        </div>
      ) : null}
    </>
  );
}
