import {
  CELL_TEXT_MAX_LENGTH,
  CHART_TYPES,
  chartTitleSchema,
  type CellValue,
  type ChartType,
  type DatasetColumn,
} from "@livecolab/shared";
import { useEffect, useId, useMemo, useSyncExternalStore } from "react";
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
import { renderChart, type ChartOption } from "../render/chart";
import type { RenderResult } from "../render/common";
import { CHART_TYPE_LABELS } from "./api";
import { ChartFigure, readChartTheme } from "./ChartFigure";
import { CommitInput } from "./CommitInput";
import { ConfigurePanel } from "./ConfigurePanel";
import { MISSING_TEXT } from "./configure";
import { browserSessionStorage } from "./pendingStorage";
import {
  ChartStore,
  PENDING_LIMIT,
  rowName,
  type ChartEdit,
  type ChartState,
  type ChartView,
} from "./store";

/** Comments and History until their tasks fill them. */
const laterSections: Omit<InspectorContent, "configure"> = {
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

/** "a, b, and c" */
function listText(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1) ?? ""}`;
}

type DrawResult = RenderResult<ChartOption>;

/** The chart's drawing, or the mappings it still needs; shared by the canvas and Configure. */
function useDrawResult(chart: ChartState | null): DrawResult | null {
  const theme = useMemo(() => readChartTheme(), []);
  return useMemo(() => {
    if (chart === null) return null;
    const animation = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const { type, config, columns, rows } = chart;
    return renderChart(type, config, { columns, rows }, theme, { animation });
  }, [chart, theme]);
}

/** The chart, or an empty state naming the mappings it still needs. */
function ChartDrawing({ result }: { result: DrawResult }) {
  if (result.kind === "empty") {
    return (
      <EmptyState title="Nothing to draw yet" headingLevel={3}>
        {`This chart needs ${listText(result.missing.map((m) => MISSING_TEXT[m]))} before it can be drawn.`}
      </EmptyState>
    );
  }
  return <ChartFigure option={result.option} label={result.label} />;
}

/** The compact chart toolbar: the chart type, changed with one `setField` operation. */
function ChartToolbar({
  type,
  editable,
  onEdit,
}: {
  type: ChartType;
  editable: boolean;
  onEdit: (edit: ChartEdit) => string | null;
}) {
  const id = useId();
  return (
    <div className="chart-toolbar">
      <label className="field-label" htmlFor={id}>
        Chart type
      </label>
      <select
        id={id}
        className="field-input chart-toolbar-select"
        value={type}
        disabled={!editable}
        onChange={(event) =>
          onEdit({ kind: "setField", target: "type", value: event.target.value })
        }
      >
        {CHART_TYPES.map((value) => (
          <option key={value} value={value}>
            {CHART_TYPE_LABELS[value]}
          </option>
        ))}
      </select>
    </div>
  );
}

/** The title field, the toolbar, the chart, and the editable data table. */
function ChartCanvas({
  chart,
  result,
  editable,
  onEdit,
}: {
  chart: ChartState;
  result: DrawResult;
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
      <ChartToolbar type={chart.type} editable={editable} onEdit={onEdit} />
      <ChartDrawing result={result} />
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

  const chart = view.status === "ready" ? view.chart : null;
  const result = useDrawResult(chart);
  const onEdit = (edit: ChartEdit) => {
    if (store === null) return null;
    const outcome = store.edit(edit);
    return outcome.ok ? null : outcome.error;
  };
  const inspector: InspectorContent = {
    configure:
      chart === null || result === null ? (
        <LoadingSkeleton shape="table" label="Loading the chart settings" />
      ) : (
        <ConfigurePanel
          chart={chart}
          missing={result.kind === "empty" ? result.missing : []}
          editable={editable}
          viewOnly={!canEdit}
          onEdit={(target, value) => onEdit({ kind: "setField", target, value })}
        />
      ),
    ...laterSections,
  };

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
  } else if (view.chart === null || store === null || result === null) {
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
        <ChartCanvas chart={view.chart} result={result} editable={editable} onEdit={onEdit} />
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
