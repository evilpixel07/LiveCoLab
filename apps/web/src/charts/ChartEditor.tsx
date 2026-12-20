import {
  AGGREGATES,
  CHART_TYPES,
  chartTitleSchema,
  type DatasetColumn,
  type FilterCondition,
} from "@livecolab/shared";
import { useEffect, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link } from "react-router";
import { AlertIcon, CloseIcon, LockIcon, ZoomInIcon, ZoomOutIcon } from "../components/icons";
import {
  AccessDenied,
  EmptyState,
  FailedState,
  LoadingSkeleton,
  NoMatchingRows,
  SaveStatus,
  ViewOnlyBadge,
} from "../components/states";
import { useAuth } from "../auth/AuthContext";
import { chartChannel, useRealtime } from "../realtime/socket";
import { AppShell, type RailLinks } from "../shell/AppShell";
import type { InspectorContent } from "../shell/Inspector";
import { renderChart, type ChartOption } from "../render/chart";
import type { ChartData, ChartTheme, RenderResult } from "../render/common";
import {
  FULL_RANGES,
  canZoomIn,
  isZoomed,
  rangesOf,
  viewOf,
  zoomBy,
  type ZoomAxis,
  type ZoomRanges,
  type ZoomView,
} from "../render/explore";
import { CHART_TYPE_LABELS } from "./api";
import { ChartFigure, readChartTheme } from "./ChartFigure";
import { ChartAccessDialog } from "./ChartAccessDialog";
import { ChartFilters } from "./ChartFilters";
import { CommitInput } from "./CommitInput";
import { DataGrid } from "./DataGrid";
import { ConfigurePanel } from "./ConfigurePanel";
import { AGGREGATE_LABELS, CONFIGURE_FIELDS, MISSING_TEXT, configValues } from "./configure";
import { filterRows, sharedFilters } from "./filters";
import { loadDatasetRows } from "../datasets/pipeline";
import { SourceStatus } from "../datasets/SourceStatus";
import { StepChips } from "../datasets/StepChips";
import { browserSessionStorage } from "./pendingStorage";
import {
  ChartStore,
  PENDING_LIMIT,
  chartData,
  type ChartEdit,
  type ChartState,
  type ChartView,
  type EditOutcome,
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
  revision: 0,
  savingFilters: false,
};

const NO_FILTERS: readonly FilterCondition[] = [];

const noSubscription = () => () => undefined;
const loadingView = () => LOADING_VIEW;

/** "a, b, and c" */
function listText(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1) ?? ""}`;
}

/**
 * The chart's drawing, the mappings it still needs, where the dataset's steps stopped, or that
 * the filters hide every row.
 */
type DrawResult =
  RenderResult<ChartOption> | { kind: "steps"; message: string } | { kind: "noRows" };

interface Drawing {
  result: DrawResult;
  theme: ChartTheme;
  /** The columns the chart can map: the dataset's, after its transformation steps. */
  columns: readonly DatasetColumn[];
  /** The rows the shared filters let through, which "My view" chooses from; none without data. */
  rows: ChartData["rows"];
  /** Rows in the chart, and before any filter. */
  counts: { shown: number; all: number };
}

const NO_ROWS = { rows: [], counts: { shown: 0, all: 0 } };

/**
 * The chart drawn from its dataset's transformed rows, after the shared filters and this viewer's
 * own (`mine`); shared by the canvas and Configure.
 */
function useDrawing(chart: ChartState | null, mine: readonly FilterCondition[]): Drawing | null {
  const theme = useMemo(() => readChartTheme(), []);
  // Apart from the drawing, so that moving a slider does not run the dataset's steps again.
  const base = useMemo(() => {
    if (chart === null) return null;
    const data = chartData(chart);
    return { data, rows: data.ok ? filterRows(data, sharedFilters(chart.config)) : [] };
  }, [chart]);
  return useMemo(() => {
    if (chart === null || base === null) return null;
    const { data } = base;
    if (!data.ok) {
      const { stepId, stepIndex, message } = data.error;
      return {
        result: {
          kind: "steps",
          message: stepId === "" ? message : `Step ${stepIndex + 1}: ${message}`,
        },
        theme,
        columns: chart.columns,
        ...NO_ROWS,
      };
    }
    const animation = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const { type, config } = chart;
    const { columns, rows: allRows } = data;
    const rows = filterRows({ columns, rows: base.rows }, mine);
    const drawn = renderChart(type, config, { columns, rows, allRows }, theme, { animation });
    const hidden = drawn.kind === "chart" && rows.length === 0 && allRows.length > 0;
    return {
      result: hidden ? { kind: "noRows" } : drawn,
      theme,
      columns,
      rows: base.rows,
      counts: { shown: rows.length, all: allRows.length },
    };
  }, [chart, base, mine, theme]);
}

/** The chart, or an empty state naming the mappings it still needs or the step that failed. */
function ChartDrawing({
  result,
  theme,
  ranges,
  onRanges,
  wheelZoom,
  clear,
}: {
  result: DrawResult;
  theme: ChartTheme;
  ranges: ZoomRanges;
  onRanges: (ranges: ZoomRanges) => void;
  wheelZoom: boolean;
  /** What this person can clear when the filters hide every row. */
  clear: { label: string; onClear: () => void } | null;
}) {
  if (result.kind === "noRows") {
    return (
      <NoMatchingRows onClearFilters={clear?.onClear ?? null} clearLabel={clear?.label ?? ""} />
    );
  }
  if (result.kind === "steps") {
    return (
      <EmptyState title="The data steps cannot run" headingLevel={3}>
        {`The chart cannot be drawn until the dataset’s steps are fixed. ${result.message}`}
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
  return (
    <ChartFigure
      option={result.option}
      label={result.label}
      exploration={result.exploration}
      theme={theme}
      ranges={ranges}
      onRanges={onRanges}
      wheelZoom={wheelZoom}
    />
  );
}

/**
 * This viewer's own zoom (AC-EXP-01-2): kept in the page only, never sent or stored. It is kept
 * as the data in view, so the same dates, numbers, or categories stay there when the data
 * changes. It starts over when none of them is left, or when the axes show something else.
 * `zoomAxes` is null while there is no chart to zoom.
 */
function useZoom(
  { type, config }: ChartState,
  zoomAxes: readonly ZoomAxis[] | null,
): [ZoomRanges, (ranges: ZoomRanges) => void] {
  const { encoding } = config as { encoding?: { x?: unknown; y?: unknown } };
  // A bar or line chart zooms its x axis only, so another y field keeps the view.
  const zoomsY = type === "scatter" || type === "heatmap";
  const axes = JSON.stringify([type, encoding?.x, zoomsY ? encoding?.y : null]);
  const [zoom, setZoom] = useState<{ axes: string; view: ZoomView } | null>(null);
  const ranges = useMemo(() => {
    if (zoom === null) return FULL_RANGES;
    if (zoom.axes !== axes) return null;
    return zoomAxes === null ? FULL_RANGES : rangesOf(zoom.view, zoomAxes);
  }, [zoom, axes, zoomAxes]);
  // Forgotten for good, so data that comes back later does not zoom the chart by itself.
  if (ranges === null) setZoom(null);
  return [
    ranges ?? FULL_RANGES,
    (next: ZoomRanges) => {
      const view = viewOf(next, zoomAxes ?? []);
      setZoom(view === null ? null : { axes, view });
    },
  ];
}

/**
 * Zoom in, zoom out, and reset, for everyone who can see the chart, and the choice to zoom with
 * the mouse wheel, which otherwise scrolls the page.
 */
function ZoomControls({
  axes,
  ranges,
  onRanges,
  wheelZoom,
  onWheelZoom,
}: {
  axes: readonly ZoomAxis[];
  ranges: ZoomRanges;
  onRanges: (ranges: ZoomRanges) => void;
  wheelZoom: boolean;
  onWheelZoom: (on: boolean) => void;
}) {
  const zoomed = isZoomed(ranges);
  // `aria-disabled`, so a button keeps the keyboard focus when it reaches its limit.
  const button = (enabled: boolean, next: () => ZoomRanges) => ({
    type: "button" as const,
    "aria-disabled": enabled ? undefined : true,
    onClick: () => {
      if (enabled) onRanges(next());
    },
  });
  return (
    <div className="chart-zoom" role="group" aria-label="Zoom, only in your view">
      <button
        type="button"
        className="button chart-wheel-zoom"
        aria-pressed={wheelZoom}
        onClick={() => onWheelZoom(!wheelZoom)}
      >
        Zoom with wheel
      </button>
      <button
        {...button(zoomed, () => zoomBy(ranges, axes, 2))}
        className="icon-button"
        aria-label="Zoom out"
      >
        <ZoomOutIcon />
      </button>
      <button
        {...button(canZoomIn(ranges, axes), () => zoomBy(ranges, axes, 0.5))}
        className="icon-button"
        aria-label="Zoom in"
      >
        <ZoomInIcon />
      </button>
      <button {...button(zoomed, () => FULL_RANGES)} className="button">
        Reset zoom
      </button>
    </div>
  );
}

/** A toolbar drop-down for a setting everyone shares. */
function ToolbarSelect({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="chart-toolbar-field">
      <span className="field-label">{label}</span>
      <select
        className="field-input chart-toolbar-select"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * The compact chart toolbar: the chart type, the series field, and the aggregation, each changed
 * for everyone with one `setField` operation (AC-EXP-03-3), and zoom. Viewers see the drop-downs
 * disabled with a view-only label.
 */
function ChartToolbar({
  chart: { type, config },
  columns,
  canEdit,
  editable,
  onEdit,
  children,
}: {
  chart: ChartState;
  columns: readonly DatasetColumn[];
  canEdit: boolean;
  editable: boolean;
  onEdit: (edit: ChartEdit) => string | null;
  children: ReactNode;
}) {
  const { series, aggregate } = configValues(config);
  const fields = CONFIGURE_FIELDS[type].Data;
  const set = (target: "type" | "encoding.series" | "encoding.aggregate", value: string | null) =>
    onEdit({ kind: "setField", target, value });
  return (
    <div className="chart-toolbar">
      <ToolbarSelect
        label="Chart type"
        value={type}
        options={CHART_TYPES.map((value) => ({ value, label: CHART_TYPE_LABELS[value] }))}
        disabled={!editable}
        onChange={(value) => set("type", value)}
      />
      {fields.includes("series") ? (
        <ToolbarSelect
          label="Series"
          value={columns.some(({ id }) => id === series) ? (series ?? "") : ""}
          options={[
            { value: "", label: "None" },
            ...columns.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          disabled={!editable}
          onChange={(value) => set("encoding.series", value === "" ? null : value)}
        />
      ) : null}
      {fields.includes("aggregate") ? (
        <ToolbarSelect
          label="Aggregation"
          value={aggregate}
          options={AGGREGATES.map((value) => ({ value, label: AGGREGATE_LABELS[value] }))}
          disabled={!editable}
          onChange={(value) => set("encoding.aggregate", value)}
        />
      ) : null}
      {canEdit ? null : <ViewOnlyBadge />}
      {children}
    </div>
  );
}

/**
 * The data table: the raw rows, editable; a placeholder while an editor's raw rows load; or, for a
 * viewer of a dataset with steps, the rows the chart draws, read-only (D43).
 */
function ChartRows({
  chart,
  editable,
  onEdit,
}: {
  chart: ChartState;
  editable: boolean;
  onEdit: (edit: ChartEdit) => string | null;
}) {
  if (chart.rawRows === "loading")
    return <LoadingSkeleton shape="table" label="Loading the rows" />;
  if (chart.rawRows === "none") {
    const data = chartData(chart);
    if (!data.ok) return null;
    const shown = { ...chart, columns: data.columns, rows: data.rows };
    return <DataGrid chart={shown} editable={false} onEdit={onEdit} />;
  }
  return <DataGrid chart={chart} editable={editable} onEdit={onEdit} />;
}

/**
 * The dataset's transformation steps, read-only, so everyone on the chart sees what the chart
 * draws; they change on the Datasets screen, which the link opens.
 */
function DatasetSteps({ chart }: { chart: ChartState }) {
  const headingId = useId();
  if (chart.pipeline.length === 0) return null;
  const path = `/w/${encodeURIComponent(chart.workspaceId)}/datasets?${new URLSearchParams({ dataset: chart.datasetId }).toString()}`;
  return (
    <section className="chart-steps" aria-labelledby={headingId}>
      <div className="chart-steps-head">
        <h3 id={headingId} className="field-label">
          Dataset steps
        </h3>
        <Link to={path}>Open the dataset</Link>
      </div>
      <StepChips columns={chart.columns} steps={chart.pipeline} label="Dataset steps" />
    </section>
  );
}

/** The title field, the toolbar, the chart, and the editable data table. */
function ChartCanvas({
  chart,
  drawing: { result, theme, columns, rows, counts },
  canEdit,
  editable,
  canRefresh,
  mine,
  onMine,
  onApplied,
  savingFilters,
  onShared,
  onEdit,
}: {
  chart: ChartState;
  drawing: Drawing;
  canEdit: boolean;
  editable: boolean;
  canRefresh: boolean;
  /** This viewer's own filters, "My view". */
  mine: readonly FilterCondition[];
  onMine: (filters: readonly FilterCondition[]) => void;
  /** These are now shared, so they leave "My view"; any changed since stay. */
  onApplied: (filters: readonly FilterCondition[]) => void;
  savingFilters: boolean;
  /** Saves the shared filters against the revision on screen; gives why it could not be sent. */
  onShared: (
    filters: readonly FilterCondition[],
    onOutcome: (outcome: EditOutcome) => void,
  ) => string | null;
  onEdit: (edit: ChartEdit) => string | null;
}) {
  const titleId = useId();
  const titleHintId = useId();
  const [ranges, setRanges] = useZoom(
    chart,
    result.kind === "chart" ? result.exploration.zoomAxes : null,
  );
  const [wheelZoom, setWheelZoom] = useState(false);
  const [filterError, setFilterError] = useState<string | null>(null);
  const shared = sharedFilters(chart.config);
  /** Saves the shared filters against the ones on screen, or says why they were not saved. */
  const saveShared = (
    filters: readonly FilterCondition[],
    conflict: string,
    onSaved?: () => void,
  ) =>
    setFilterError(
      onShared(filters, (outcome) => {
        setFilterError(outcome.ok ? null : outcome.conflict ? conflict : outcome.message);
        if (outcome.ok) onSaved?.();
      }),
    );
  const NOT_REMOVED =
    "Another editor changed the filters for everyone first, so nothing was removed. The latest ones are shown here.";
  let clear = null;
  if (mine.length > 0) clear = { label: "Clear my filters", onClear: () => onMine([]) };
  else if (editable && !savingFilters) {
    clear = { label: "Clear filters for everyone", onClear: () => saveShared([], NOT_REMOVED) };
  }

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
      <ChartToolbar
        chart={chart}
        columns={columns}
        canEdit={canEdit}
        editable={editable}
        onEdit={onEdit}
      >
        {result.kind === "chart" ? (
          <ZoomControls
            axes={result.exploration.zoomAxes}
            ranges={ranges}
            onRanges={setRanges}
            wheelZoom={wheelZoom}
            onWheelZoom={setWheelZoom}
          />
        ) : null}
      </ChartToolbar>
      {result.kind === "steps" ? null : (
        <ChartFilters
          config={chart.config}
          columns={columns}
          rows={rows}
          shared={shared}
          mine={mine}
          counts={counts}
          canEdit={canEdit}
          editable={editable}
          onMine={onMine}
          saving={savingFilters}
          error={filterError}
          onError={setFilterError}
          onApply={(next, applied) =>
            saveShared(
              next,
              "Another editor changed the filters for everyone first, so yours were not applied. The latest ones are shown here, and yours are still in My view. Review them, then apply again.",
              () => onApplied(applied),
            )
          }
          onRemoveShared={(index) =>
            saveShared(
              shared.filter((_, at) => at !== index),
              NOT_REMOVED,
            )
          }
        />
      )}
      {chart.datasetSource === null ? null : (
        <SourceStatus
          key={chart.datasetId}
          datasetId={chart.datasetId}
          source={chart.datasetSource}
          canRefresh={canRefresh}
        />
      )}
      <ChartDrawing
        result={result}
        theme={theme}
        ranges={ranges}
        onRanges={setRanges}
        wheelZoom={wheelZoom}
        clear={clear}
      />
      <DatasetSteps chart={chart} />
      <ChartRows chart={chart} editable={editable} onEdit={onEdit} />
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
  canRefresh,
  links,
}: {
  workspaceId: string;
  workspaceName: string;
  chartId: string;
  /** Refreshing a dataset needs the editor or admin role, whatever the level on this chart. */
  canRefresh: boolean;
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
            loadRows: loadDatasetRows,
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

  // Admins manage who may see and edit the chart; share links join this dialog later.
  const [accessOpen, setAccessOpen] = useState(false);
  const share =
    view.status === "ready" && view.level === "manage" ? (
      <>
        <button type="button" className="button" onClick={() => setAccessOpen(true)}>
          <LockIcon small />
          Share
        </button>
        <ChartAccessDialog
          chartId={chartId}
          workspaceId={workspaceId}
          open={accessOpen}
          onClose={() => setAccessOpen(false)}
        />
      </>
    ) : null;

  const chart = view.status === "ready" ? view.chart : null;
  // "My view" (AC-EXP-03-1): this viewer's own filters, in the page only, for one chart and data.
  const viewKey = `${chartId} ${chart?.datasetId ?? ""}`;
  const [myView, setMyView] = useState({ key: "", filters: NO_FILTERS });
  const mine = myView.key === viewKey ? myView.filters : NO_FILTERS;
  const drawing = useDrawing(chart, mine);
  const onEdit = (edit: ChartEdit) => {
    if (store === null) return null;
    const outcome = store.edit(edit);
    return outcome.ok ? null : outcome.error;
  };
  const inspector: InspectorContent = {
    configure:
      chart === null || drawing === null ? (
        <LoadingSkeleton shape="table" label="Loading the chart settings" />
      ) : (
        <ConfigurePanel
          chart={chart}
          columns={drawing.columns}
          missing={drawing.result.kind === "empty" ? drawing.result.missing : []}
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
  } else if (view.chart === null || store === null || drawing === null) {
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
          drawing={drawing}
          canEdit={canEdit}
          editable={editable}
          canRefresh={canRefresh}
          mine={mine}
          onMine={(filters) => setMyView({ key: viewKey, filters })}
          onApplied={(applied) =>
            setMyView(({ key, filters }) => ({
              key,
              filters: filters.filter((filter) => !applied.includes(filter)),
            }))
          }
          savingFilters={view.savingFilters}
          onShared={(value, onOutcome) => {
            const edit = { kind: "setField", target: "filters.shared", value } as const;
            const result = store.edit(edit, { reviewed: view.revision, onOutcome });
            return result.ok ? null : result.error;
          }}
          onEdit={onEdit}
        />
      </>
    );
  }

  return (
    <AppShell
      workspaceName={workspaceName}
      title={view.chart?.title ?? "Chart"}
      status={status}
      share={share}
      links={links}
      inspector={inspector}
    >
      {content}
    </AppShell>
  );
}
