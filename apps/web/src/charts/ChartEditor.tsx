import {
  CELL_TEXT_MAX_LENGTH,
  chartTitleSchema,
  type CellValue,
  type DatasetColumn,
} from "@livecolab/shared";
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { Link } from "react-router";
import { AlertIcon, CloseIcon } from "../components/icons";
import {
  AccessDenied,
  EmptyState,
  FailedState,
  LoadingSkeleton,
  SaveStatus,
  ViewOnlyBadge,
} from "../components/states";
import { useAuth } from "../auth/AuthContext";
import { chartChannel, useRealtime } from "../realtime/socket";
import { AppShell, type RailLinks } from "../shell/AppShell";
import type { InspectorContent } from "../shell/Inspector";
import { renderBarLine, type MissingMapping } from "../render/barLine";
import { ChartFigure, readChartTheme } from "./ChartFigure";
import { browserSessionStorage } from "./pendingStorage";
import {
  ChartStore,
  PENDING_LIMIT,
  rowName,
  type ChartEdit,
  type ChartState,
  type ChartView,
} from "./store";

const inspector: InspectorContent = {
  configure: (
    <EmptyState title="Nothing else to configure yet" headingLevel={3}>
      Edit the title and the data on the chart canvas.
    </EmptyState>
  ),
  comments: (
    <EmptyState title="No comments yet" headingLevel={3}>
      Comments on this chart appear here.
    </EmptyState>
  ),
  history: (
    <EmptyState title="No versions yet" headingLevel={3}>
      Saved versions of this chart appear here.
    </EmptyState>
  ),
};

const LOADING_VIEW: ChartView = {
  status: "loading",
  level: null,
  chart: null,
  pendingCount: 0,
  connection: "online",
  paused: false,
  message: null,
};

const noSubscription = () => () => undefined;
const loadingView = () => LOADING_VIEW;

/**
 * A text input that keeps the user's draft while they type and commits it on Enter or when
 * focus leaves; Escape drops the draft. Without a draft it shows the rendered value, so edits by
 * others appear in fields the user is not editing. A refused draft stays visible with its error.
 */
function CommitInput({
  id,
  label,
  value,
  disabled,
  onCommit,
  className,
  numeric = false,
  maxLength,
  describedBy,
}: {
  id?: string;
  label?: string;
  value: string;
  disabled: boolean;
  /** Returns an error to show, or null when the draft was accepted. */
  onCommit: (draft: string) => string | null;
  className: string;
  numeric?: boolean;
  maxLength?: number;
  describedBy?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  function commit() {
    if (draft === null) return;
    const result = draft === value ? null : onCommit(draft);
    setError(result);
    if (result === null) setDraft(null);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      setDraft(null);
      setError(null);
    }
  }

  const description = [describedBy, error === null ? undefined : errorId]
    .filter((part) => part !== undefined)
    .join(" ");
  return (
    <>
      <input
        id={id}
        className={className}
        type="text"
        inputMode={numeric ? "decimal" : undefined}
        aria-label={label}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={description === "" ? undefined : description}
        value={draft ?? value}
        disabled={disabled}
        maxLength={maxLength}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={commit}
      />
      {error === null ? null : (
        <span className="field-error meta" id={errorId}>
          <AlertIcon small />
          {error}
        </span>
      )}
    </>
  );
}

function cellText(value: CellValue | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/**
 * The value to send for a typed cell. An emptied cell is sent as "", which the shared operation
 * schema turns into null, the one stored form of an empty cell.
 */
function cellValue(column: DatasetColumn, draft: string): { value: unknown } | { error: string } {
  if (column.type !== "number") return { value: draft };
  const text = draft.trim();
  if (text === "") return { value: "" };
  const number = Number(text);
  return Number.isFinite(number) ? { value: number } : { error: "Enter a number." };
}

const MISSING_TEXT: Record<MissingMapping, string> = {
  x: "an x field",
  y: "one or more numeric y fields",
  series: "a series field that exists in the data",
};

/** "a, b, and c" */
function listText(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1) ?? ""}`;
}

/** The chart, or an empty state naming the mappings it still needs. */
function ChartDrawing({ chart }: { chart: ChartState }) {
  const theme = useMemo(() => readChartTheme(), []);
  const { type, config, columns, rows } = chart;
  const result = useMemo(() => {
    if (type !== "bar" && type !== "line") return null;
    const animation = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    return renderBarLine(type, config, { columns, rows }, theme, { animation });
  }, [type, config, columns, rows, theme]);

  if (result === null) {
    return (
      <EmptyState title="Can’t draw this chart yet" headingLevel={3}>
        This chart type can’t be drawn yet.
      </EmptyState>
    );
  }
  if (result.kind === "empty") {
    return (
      <EmptyState title="Nothing to draw yet" headingLevel={3}>
        {`This chart needs ${listText(result.missing.map((m) => MISSING_TEXT[m]))} before it can be drawn.`}
      </EmptyState>
    );
  }
  return <ChartFigure option={result.option} label={result.label} />;
}

/** The title field, the chart, and the editable data table. */
function ChartCanvas({
  chart,
  editable,
  onEdit,
}: {
  chart: ChartState;
  editable: boolean;
  onEdit: (edit: ChartEdit) => string | null;
}) {
  const titleId = useId();
  const titleHintId = useId();
  const { columns, rows } = chart;

  return (
    <div className="chart-editor">
      <div className="field chart-title-field">
        <label className="field-label" htmlFor={titleId}>
          Chart title
        </label>
        <CommitInput
          id={titleId}
          className="field-input"
          value={chart.title}
          disabled={!editable}
          describedBy={titleHintId}
          maxLength={80}
          onCommit={(draft) => {
            const parsed = chartTitleSchema.safeParse(draft);
            if (!parsed.success) return parsed.error.issues[0]?.message ?? "Enter a chart title.";
            if (parsed.data === chart.title) return null;
            return onEdit({ kind: "setField", target: "title", value: parsed.data });
          }}
        />
        <span className="meta" id={titleHintId}>
          Up to 80 characters. Press Enter to save.
        </span>
      </div>
      <ChartDrawing chart={chart} />
      <div className="data-table-wrap">
        <table className="data-table">
          <caption className="data-table-caption panel-title">{chart.datasetName}</caption>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column.id} scope="col">
                  {column.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const name = rowName(columns, row) ?? `row ${index + 1}`;
              return (
                <tr key={row.id}>
                  {columns.map((column) => (
                    <td key={column.id}>
                      <CommitInput
                        className={
                          column.type === "number"
                            ? "cell-input cell-input-number tabular-nums"
                            : "cell-input"
                        }
                        label={`${column.name}, ${name}`}
                        value={cellText(row.data[column.id])}
                        disabled={!editable}
                        numeric={column.type === "number"}
                        maxLength={CELL_TEXT_MAX_LENGTH}
                        onCommit={(draft) => {
                          const parsed = cellValue(column, draft);
                          if ("error" in parsed) return parsed.error;
                          return onEdit({
                            kind: "setCell",
                            rowId: row.id,
                            columnId: column.id,
                            value: parsed.value,
                          });
                        }}
                      />
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * The chart editor at `/w/:workspaceId/c/:chartId`: joins the chart over the signed-in user's
 * socket, shows the chart title and the saving status in the header, and renders the chart and
 * its data from the chart store. Viewers get the same page with the controls disabled and a
 * view-only label.
 */
export function ChartEditorPage({
  workspaceId,
  workspaceName,
  chartId,
  links,
}: {
  workspaceId: string;
  workspaceName: string;
  chartId: string;
  links: RailLinks;
}) {
  const socket = useRealtime();
  const userId = useAuth().user?.id;
  const store = useMemo(
    () =>
      socket === null || userId === undefined
        ? null
        : new ChartStore({
            chartId,
            userId,
            workspaceId,
            channel: chartChannel(socket),
            storage: browserSessionStorage(),
          }),
    [socket, userId, chartId, workspaceId],
  );
  useEffect(() => {
    if (store === null) return;
    store.start();
    return () => store.stop();
  }, [store]);
  const view = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getView ?? loadingView,
  );

  const canEdit = view.level === "edit" || view.level === "manage";
  // At the pending-queue cap, editing pauses until the queued edits are saved.
  const editable = canEdit && !view.paused;
  let status = null;
  if (view.status === "ready") {
    if (view.connection === "reconnecting") status = <SaveStatus state="reconnecting" />;
    else if (canEdit) status = <SaveStatus state={view.pendingCount > 0 ? "saving" : "saved"} />;
    else status = <ViewOnlyBadge />;
  }

  const message =
    view.message === null || store === null ? null : (
      <div className="form-error chart-message" role="alert">
        <AlertIcon />
        <p>{view.message}</p>
        <button
          type="button"
          className="icon-button"
          aria-label="Dismiss"
          onClick={() => store.dismissMessage()}
        >
          <CloseIcon />
        </button>
      </div>
    );

  let content;
  if (view.status === "not_found") {
    content = (
      <>
        {message}
        <AccessDenied actions={<Link to={links.charts}>Go to Charts</Link>} />
      </>
    );
  } else if (view.status === "failed") {
    content = (
      <FailedState title="Could not open this chart" onRetry={() => store?.retry()}>
        Check your connection and try again.
      </FailedState>
    );
  } else if (view.chart === null || store === null) {
    content = <LoadingSkeleton shape="chart" label="Loading the chart" />;
  } else {
    content = (
      <>
        {message}
        {canEdit && view.paused ? (
          <div className="notice-warning chart-message" role="status">
            <AlertIcon />
            <p>
              Editing is paused: {PENDING_LIMIT} edits are waiting to be saved. They’ll be sent when
              the connection returns.
            </p>
          </div>
        ) : null}
        <ChartCanvas
          chart={view.chart}
          editable={editable}
          onEdit={(edit) => {
            const result = store.edit(edit);
            return result.ok ? null : result.error;
          }}
        />
      </>
    );
  }

  return (
    <AppShell
      workspaceName={workspaceName}
      title={view.chart?.title ?? "Chart"}
      status={status}
      links={links}
      inspector={inspector}
    >
      {content}
    </AppShell>
  );
}
