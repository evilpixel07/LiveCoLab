import {
  AGGREGATES,
  CHART_TYPES,
  chartTitleSchema,
  type AnnotationAnchor,
  type DatasetColumn,
  type FilterCondition,
  type RestorePlan,
  type VersionPreview,
} from "@livecolab/shared";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Link } from "react-router";
import {
  AlertIcon,
  CloseIcon,
  CommentIcon,
  EyeIcon,
  LockIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "../components/icons";
import {
  AccessDenied,
  EmptyState,
  FailedState,
  LoadingSkeleton,
  NoMatchingRows,
  SaveStatus,
  ViewOnlyBadge,
} from "../components/states";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useAuth } from "../auth/AuthContext";
import { chartChannel, useRealtime } from "../realtime/socket";
import { PresenceAvatars } from "./PresenceAvatars";
import { usePresence, type PresenceStore } from "./presenceStore";
import { AppShell, type RailLinks } from "../shell/AppShell";
import type { InspectorContent, InspectorSectionId } from "../shell/Inspector";
import { renderChart, type ChartOption } from "../render/chart";
import type { ChartData, ChartTheme, ComparisonLayer, RenderResult } from "../render/common";
import { matchCounts } from "../render/compare";
import {
  FULL_RANGES,
  canZoomIn,
  isZoomed,
  rangesOf,
  shownText,
  viewOf,
  zoomBy,
  type ZoomAxis,
  type ZoomRanges,
  type ZoomView,
} from "../render/explore";
import { CHART_TYPE_LABELS } from "./api";
import { ChartFigure, readChartTheme, readMarkStyle, type FigureComments } from "./ChartFigure";
import { annotationMarks, describeAnchor } from "./annotationMarks";
import { useAnnotations } from "./annotationStore";
import { CommentsPanel, type CommentDraft } from "./CommentsPanel";
import { ChartAccessDialog } from "./ChartAccessDialog";
import { ChartFilters } from "./ChartFilters";
import { ChartTables } from "./ChartTables";
import {
  ComparisonForm,
  ComparisonSummary,
  type ComparedState,
  type SaveComparison,
} from "./ComparisonPanel";
import { comparisonLayer, filterLayer, savedComparison } from "./comparison";
import { useComparison, type ComparisonView } from "./comparisonStore";
import { CommitInput } from "./CommitInput";
import { DataGrid } from "./DataGrid";
import { ConfigurePanel } from "./ConfigurePanel";
import { AGGREGATE_LABELS, CONFIGURE_FIELDS, MISSING_TEXT, configValues } from "./configure";
import { filterRows, filtersText, sharedFilters } from "./filters";
import { loadDatasetRows } from "../datasets/pipeline";
import { SourceStatus } from "../datasets/SourceStatus";
import { StepChips } from "../datasets/StepChips";
import { HistoryPanel } from "./HistoryPanel";
import { browserSessionStorage } from "./pendingStorage";
import {
  ChartStore,
  PENDING_LIMIT,
  chartData,
  snapshotPipeline,
  type ChartEdit,
  type ChartState,
  type ChartView,
  type EditOutcome,
} from "./store";
import {
  listText,
  loadRestorePlan,
  planText,
  restoreVersion,
  usePreview,
  useRestoredNotice,
  useVersions,
  versionTime,
  type PreviewState,
} from "./versions";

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
  savingComparison: false,
};

const NO_FILTERS: readonly FilterCondition[] = [];
const NO_COMPARISON: ComparisonView = { status: "none" };

const noSubscription = () => () => undefined;
const loadingView = () => LOADING_VIEW;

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
  /** The comparison as drawn, or why its saved fields no longer fit; both null without one. */
  compared: ComparedState | null;
  comparisonProblem: string | null;
  /** The rows drawn and those before any filter, for annotations; null without data. */
  data: ChartData | null;
}

const NO_ROWS = {
  rows: [],
  counts: { shown: 0, all: 0 },
  compared: null,
  comparisonProblem: null,
};

/**
 * The chart drawn from its dataset's transformed rows, after the shared filters and this viewer's
 * own (`mine`), with the dataset it compares with when that is loaded; shared by the canvas and
 * Configure.
 */
function useDrawing(
  chart: ChartState | null,
  mine: readonly FilterCondition[],
  comparison: ComparisonView,
): Drawing | null {
  const theme = useMemo(() => readChartTheme(), []);
  // Apart from the drawing, so that moving a slider does not run the dataset's steps again.
  const base = useMemo(() => {
    if (chart === null) return null;
    const data = chartData(chart);
    const shared = sharedFilters(chart.config);
    const rows = data.ok ? filterRows(data, shared) : [];
    const saved = savedComparison(chart.config);
    const loaded = "data" in comparison ? comparison.data : null;
    let layer: ComparisonLayer | null = null;
    let problem: string | null = null;
    if (data.ok && saved !== null && loaded?.datasetId === saved.datasetId && loaded.output.ok) {
      const { columns, rows: otherRows } = loaded.output;
      const fitted = comparisonLayer(
        chart.type,
        saved,
        {
          name: chart.datasetName,
          columns: data.columns,
          y: configValues(chart.config).y[0] ?? null,
        },
        { name: loaded.name, columns, rows: otherRows },
      );
      if (fitted.ok) layer = filterLayer(fitted.layer, columns, shared);
      else problem = fitted.needs;
      return { data, rows, shared, layer, problem, otherColumns: columns };
    }
    return { data, rows, shared, layer, problem, otherColumns: [] };
  }, [chart, comparison]);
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
        data: null,
      };
    }
    const animation = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const { type, config } = chart;
    const { columns, rows: allRows } = data;
    const rows = filterRows({ columns, rows: base.rows }, mine);
    const { layer, problem, shared, otherColumns } = base;
    const compare = layer === null ? undefined : filterLayer(layer, otherColumns, mine);
    const drawn = renderChart(
      type,
      config,
      { columns, rows, allRows, comparison: compare },
      theme,
      { animation },
    );
    const hidden =
      drawn.kind === "chart" &&
      rows.length === 0 &&
      allRows.length > 0 &&
      (compare === undefined || compare.rows.length === 0);
    return {
      result: hidden ? { kind: "noRows" } : drawn,
      theme,
      columns,
      rows: base.rows,
      counts: { shown: rows.length, all: allRows.length },
      compared:
        compare === undefined || drawn.kind !== "chart" || hidden
          ? null
          : {
              counts: matchCounts(rows, compare),
              names: compare.names,
              ...(drawn.colorScales && { colorScales: drawn.colorScales }),
              ownFiltersOnly: [...shared, ...mine].some(
                ({ columnId }) => columnId !== compare.join.id,
              ),
            },
      comparisonProblem: problem,
      data: { columns, rows, allRows },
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
  names,
  clear,
  asTable,
  filterNote,
  comments,
  presence,
}: {
  result: DrawResult;
  theme: ChartTheme;
  ranges: ZoomRanges;
  onRanges: (ranges: ZoomRanges) => void;
  wheelZoom: boolean;
  /** The two datasets of a comparison. */
  names: readonly [own: string, other: string] | null;
  /** What this person can clear when the filters hide every row. */
  clear: { label: string; onClear: () => void } | null;
  /** "View as table" is on: the values instead of the picture. */
  asTable: boolean;
  /** The filters the chart is drawn with, in words, added to its description. */
  filterNote: string;
  /** Annotations on the chart's own drawing. */
  comments: FigureComments | undefined;
  /** Collaborators' cursors, on the chart's own drawing too. */
  presence: PresenceStore | null;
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
  if (asTable) return <ChartTables tables={[...result.tables, ...(result.beside?.tables ?? [])]} />;
  const shared = { theme, ranges, onRanges, wheelZoom };
  const described = (text: string) => (filterNote === "" ? text : `${text}. ${filterNote}`);
  const { option, exploration, beside } = result;
  const label = described(result.label);
  if (beside === undefined || names === null) {
    return (
      <ChartFigure
        option={option}
        label={label}
        exploration={exploration}
        comments={comments}
        presence={presence}
        {...shared}
      />
    );
  }
  // The same zoom in both, so they keep showing the same part of the shared scale.
  return (
    <div className="chart-pair">
      {[
        { option, label, exploration },
        { ...beside, label: described(beside.label) },
      ].map(({ option: drawn, label: text, exploration: explored }, index) => (
        <figure key={index}>
          <figcaption className="field-label">{names[index]}</figcaption>
          <ChartFigure
            option={drawn}
            label={text}
            exploration={explored}
            {...shared}
            comments={index === 0 ? comments : undefined}
            presence={index === 0 ? presence : null}
            name={`Chart values of ${names[index] ?? ""}`}
          />
        </figure>
      ))}
    </div>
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
  // While comparing, the match field is the x axis.
  const x = savedComparison(config)?.joinColumnId ?? encoding?.x;
  const axes = JSON.stringify([type, x, zoomsY ? encoding?.y : null]);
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
      {/* What is in view, for those who cannot see the axes; read with the group. */}
      <span className="visually-hidden chart-zoom-shown">{shownText(ranges, axes) ?? ""}</span>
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
 * draws; they change on the Datasets screen, which the link opens. A version's own steps may no
 * longer be the ones there, so they are not `linked`.
 */
function DatasetSteps({ chart, linked = true }: { chart: ChartState; linked?: boolean }) {
  const headingId = useId();
  if (chart.pipeline.length === 0) return null;
  const path = `/w/${encodeURIComponent(chart.workspaceId)}/datasets?${new URLSearchParams({ dataset: chart.datasetId }).toString()}`;
  return (
    <section className="chart-steps" aria-labelledby={headingId}>
      <div className="chart-steps-head">
        <h3 id={headingId} className="field-label">
          Dataset steps
        </h3>
        {linked ? <Link to={path}>Open the dataset</Link> : null}
      </div>
      <StepChips columns={chart.columns} steps={chart.pipeline} label="Dataset steps" />
    </section>
  );
}

/** A version as a chart nobody can edit; its comparison is loaded with it. */
function previewedChart(
  { chart, config, columns, rows, pipeline, output }: VersionPreview,
  workspaceId: string,
): ChartState {
  return {
    workspaceId,
    title: chart.title,
    type: chart.type,
    config,
    datasetId: chart.dataset.id,
    datasetName: chart.dataset.name,
    datasetReadOnly: false,
    datasetSource: null,
    columns,
    rows: rows ?? [],
    rawRows: rows === null ? "none" : "loaded",
    ...snapshotPipeline(pipeline, output),
  };
}

function previewedComparison(comparison: VersionPreview["comparison"]): ComparisonView {
  if (comparison === null) return { status: "none" };
  return comparison.status === "ok"
    ? { status: "ready", data: comparison }
    : { status: "unavailable" };
}

const notEditable = () => null;

/**
 * A version's chart, read-only and as it was saved: its shared filters, the whole range, and no
 * comments or cursors, which belong to the current chart (PRD D59).
 */
function PreviewCanvas({
  chart,
  drawing: { result, theme, columns, compared, comparisonProblem },
  comparison,
}: {
  chart: ChartState;
  drawing: Drawing;
  comparison: ComparisonView;
}) {
  const [ranges, setRanges] = useZoom(
    chart,
    result.kind === "chart" ? result.exploration.zoomAxes : null,
  );
  const [wheelZoom, setWheelZoom] = useState(false);
  const [asTable, setAsTable] = useState(false);
  const saved = savedComparison(chart.config);
  const filters = filtersText(sharedFilters(chart.config), NO_FILTERS, columns);
  return (
    <div className="chart-editor">
      <h2 className="panel-title preview-title">{chart.title}</h2>
      {result.kind === "chart" ? (
        <div className="chart-toolbar">
          <button
            type="button"
            className="button chart-table-toggle"
            aria-pressed={asTable}
            onClick={() => setAsTable(!asTable)}
          >
            View as table
          </button>
          {asTable ? null : (
            <ZoomControls
              axes={result.exploration.zoomAxes}
              ranges={ranges}
              onRanges={setRanges}
              wheelZoom={wheelZoom}
              onWheelZoom={setWheelZoom}
            />
          )}
        </div>
      ) : null}
      {saved === null ? null : (
        <section className="comparison" aria-label="Comparison">
          <ComparisonSummary
            chart={chart}
            columns={columns}
            saved={saved}
            view={comparison}
            compared={compared}
            problem={comparisonProblem}
            canEdit={false}
            onRetry={notEditable}
          />
          <p className="meta">The other dataset is shown with its current data.</p>
        </section>
      )}
      {filters === "" ? null : <p className="meta preview-filters">{filters}</p>}
      <ChartDrawing
        comments={undefined}
        result={result}
        theme={theme}
        ranges={ranges}
        onRanges={setRanges}
        wheelZoom={wheelZoom}
        names={compared?.names ?? null}
        clear={null}
        asTable={asTable}
        filterNote={filters}
        presence={null}
      />
      <DatasetSteps chart={chart} linked={false} />
      <ChartRows chart={chart} editable={false} onEdit={notEditable} />
    </div>
  );
}

/**
 * Restores the previewed version for everyone, after a confirmation that says what happens to the
 * data and names the charts that stay as they are (AC-COL-04-1, AC-COL-04-3).
 */
function RestoreAction({
  preview: { chartId, number },
  waiting,
  onRestored,
}: {
  preview: PreviewState;
  /** Edits made here are not saved yet; a restore now would discard them. */
  waiting: boolean;
  onRestored: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<RestorePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const review = async () => {
    if (busy || waiting) return;
    setBusy(true);
    setError(null);
    const answer = await loadRestorePlan(chartId, number);
    setBusy(false);
    if (answer.ok) setPlan(answer.plan);
    else setError(answer.error);
  };
  const confirm = async () => {
    if (busy) return;
    setPlan(null);
    setBusy(true);
    const refused = await restoreVersion(chartId, number);
    setBusy(false);
    if (refused === null) onRestored();
    else setError(refused);
  };
  return (
    <>
      <button
        type="button"
        className="button button-primary"
        aria-disabled={busy || waiting || undefined}
        onClick={() => void review()}
      >
        Restore this version
      </button>
      {waiting ? (
        <p className="meta preview-banner-note">You can restore once your edits are saved.</p>
      ) : null}
      {error === null ? null : (
        <div className="form-error preview-banner-note" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      <ConfirmDialog
        open={plan !== null}
        title={`Restore version ${number}?`}
        confirmLabel="Restore for everyone"
        danger={false}
        onConfirm={() => void confirm()}
        onCancel={() => setPlan(null)}
      >
        {plan === null ? null : planText(plan).map((line) => <p key={line}>{line}</p>)}
      </ConfirmDialog>
    </>
  );
}

/**
 * Says which version is on screen, that only this viewer sees it, and leads back. Restoring it,
 * for editors, is a separate action with its own confirmation.
 */
function PreviewBanner({
  preview,
  onClose,
  children,
}: {
  preview: PreviewState;
  onClose: () => void;
  children: ReactNode;
}) {
  const version = preview.status === "ready" ? preview.data.version : null;
  const label = version?.label ?? null;
  return (
    <div className="preview-banner">
      <EyeIcon />
      <div className="preview-banner-text" role="status">
        <p className="preview-banner-name">
          Previewing version {preview.number}
          {label === null ? null : `: ${label}`}
        </p>
        <p className="meta">
          {version === null ? null : `Saved ${versionTime(version.createdAt)}. `}
          Read-only, and only you see it. The current chart is unchanged.
        </p>
      </div>
      <button type="button" className="button" onClick={onClose}>
        Back to current chart
      </button>
      {children}
    </div>
  );
}

/** The title field, the toolbar, the chart, and the editable data table. */
function ChartCanvas({
  covered,
  chart,
  drawing: { result, theme, columns, rows, counts, compared, comparisonProblem },
  canEdit,
  editable,
  canRefresh,
  mine,
  onMine,
  onApplied,
  savingFilters,
  onShared,
  comparison,
  onEdit,
  comments,
  presence,
}: {
  /** A preview is shown instead: everything here is kept, but nothing is drawn. */
  covered: boolean;
  chart: ChartState;
  drawing: Drawing;
  /** Annotations, and whether comment mode is on; null when this person cannot comment. */
  comments: {
    figure: Omit<FigureComments, "commenting"> | undefined;
    commenting: boolean;
    onCommenting: (on: boolean) => void;
    hint: string | null;
  } | null;
  presence: PresenceStore | null;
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
  comparison: {
    view: ComparisonView;
    retry: () => void;
    /** The chart revision on screen. */
    revision: number;
    saving: boolean;
    onSave: SaveComparison;
  };
  onEdit: (edit: ChartEdit) => string | null;
}) {
  const titleId = useId();
  const titleHintId = useId();
  const [ranges, setRanges] = useZoom(
    chart,
    result.kind === "chart" ? result.exploration.zoomAxes : null,
  );
  const [wheelZoom, setWheelZoom] = useState(false);
  const compareButton = useRef<HTMLButtonElement>(null);
  const [comparing, setComparing] = useState(false);
  // "View as table": this viewer's own choice, never shared, and off again after a reload.
  const [asTable, setAsTable] = useState(false);
  const saved = savedComparison(chart.config);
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
        {canEdit && result.kind !== "steps" ? (
          <button
            ref={compareButton}
            type="button"
            className="button"
            aria-expanded={comparing}
            onClick={() => setComparing(!comparing)}
          >
            {saved === null ? "Compare" : "Edit comparison"}
          </button>
        ) : null}
        {result.kind === "chart" ? (
          <button
            type="button"
            className="button chart-table-toggle"
            aria-pressed={asTable}
            onClick={() => setAsTable(!asTable)}
          >
            View as table
          </button>
        ) : null}
        {result.kind === "chart" && !asTable && comments !== null ? (
          <button
            type="button"
            className="button chart-comment-toggle"
            aria-pressed={comments.commenting}
            onClick={() => comments.onCommenting(!comments.commenting)}
          >
            <CommentIcon />
            Comment
          </button>
        ) : null}
        {result.kind === "chart" && !asTable ? (
          <ZoomControls
            axes={result.exploration.zoomAxes}
            ranges={ranges}
            onRanges={setRanges}
            wheelZoom={wheelZoom}
            onWheelZoom={setWheelZoom}
          />
        ) : null}
      </ChartToolbar>
      {saved === null ? null : (
        <section className="comparison" aria-label="Comparison">
          <ComparisonSummary
            chart={chart}
            columns={columns}
            saved={saved}
            view={comparison.view}
            compared={compared}
            problem={comparisonProblem}
            canEdit={canEdit}
            onRetry={comparison.retry}
          />
        </section>
      )}
      {comparing && canEdit && result.kind !== "steps" ? (
        <ComparisonForm
          key={chart.datasetId}
          chart={chart}
          columns={columns}
          saved={saved}
          revision={comparison.revision}
          saving={comparison.saving}
          editable={editable}
          onSave={comparison.onSave}
          onClose={() => {
            setComparing(false);
            compareButton.current?.focus();
          }}
        />
      ) : null}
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
      {comments?.commenting === true && result.kind === "chart" && !asTable ? (
        <p className="chart-comment-hint" role="status">
          {comments.hint ??
            "Select a point to comment on it, or drag across the chart to comment on a range."}
        </p>
      ) : null}
      {covered ? null : (
        <ChartDrawing
          comments={
            comments?.figure === undefined
              ? undefined
              : { ...comments.figure, commenting: comments.commenting }
          }
          result={result}
          theme={theme}
          ranges={ranges}
          onRanges={setRanges}
          wheelZoom={wheelZoom}
          names={compared?.names ?? null}
          clear={clear}
          asTable={asTable}
          filterNote={filtersText(shared, mine, columns)}
          presence={presence}
        />
      )}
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
  const comparedId = chart === null ? null : (savedComparison(chart.config)?.datasetId ?? null);
  const comparison = useComparison(socket, chartId, comparedId);
  const drawing = useDrawing(chart, mine, comparison.view);
  const onEdit = (edit: ChartEdit) => {
    if (store === null) return null;
    const outcome = store.edit(edit);
    return outcome.ok ? null : outcome.error;
  };

  // Version history (COL-03): the list, and the version only this viewer previews, if any. The
  // current chart stays loaded and live underneath.
  const versions = useVersions(socket, chartId);
  const { preview, open: openPreview, close: closePreview } = usePreview(chartId);
  // A chart that is no longer theirs takes its versions with it.
  if (view.status === "not_found" && preview !== null) closePreview();
  const previewed = useMemo(() => {
    if (preview?.status !== "ready") return null;
    return {
      chart: previewedChart(preview.data, workspaceId),
      comparison: previewedComparison(preview.data.comparison),
    };
  }, [preview, workspaceId]);
  const previewDrawing = useDrawing(
    previewed?.chart ?? null,
    NO_FILTERS,
    previewed?.comparison ?? NO_COMPARISON,
  );
  const currentRef = useRef<HTMLDivElement>(null);
  const showCurrent = () => {
    closePreview();
    // The button goes with the preview; the current chart takes the focus.
    requestAnimationFrame(() => currentRef.current?.focus());
  };
  const restored = useRestoredNotice(socket, chartId);
  // Edits made here that a saved version would miss, or a restore would discard.
  const waiting = view.pendingCount > 0 || view.connection !== "online";

  // Annotations (EXP-05): the threads, this viewer's comment mode, selected thread, new
  // comment, and whether resolved markers are drawn; none of it but the threads is shared.
  const annotations = useAnnotations(socket, chartId);
  // Presence (COL-01): who else is on the chart, and their cursors; never saved.
  const presence = usePresence(socket, chartId, userId);
  const [commenting, setCommenting] = useState(false);
  const [selectedNote, setSelectedNote] = useState<string | null>(null);
  const [draft, setDraft] = useState<CommentDraft | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [commentHint, setCommentHint] = useState<string | null>(null);
  const [openSection, setOpenSection] = useState<{
    id: InspectorSectionId | null;
    seq: number;
  } | null>(null);
  const markStyle = useMemo(() => readMarkStyle(), []);
  const drawn = drawing?.result.kind === "chart" ? drawing.result : null;
  const places = drawn?.places ?? null;
  const { marks, states } = useMemo(
    () =>
      annotationMarks({
        annotations: annotations.view.annotations,
        places,
        data: drawing?.data ?? null,
        hiddenByFilters: drawing?.result.kind === "noRows",
        selected: selectedNote,
        showResolved,
      }),
    [annotations.view.annotations, places, drawing, selectedNote, showResolved],
  );
  const showSection = (id: InspectorSectionId | null) =>
    setOpenSection((asked) => ({ id, seq: (asked?.seq ?? 0) + 1 }));
  const showComments = () => showSection("comments");
  const onPreview = (number: number | null) => {
    if (number === null) closePreview();
    else {
      setCommenting(false);
      openPreview(number);
    }
    // On a narrow page the list covers the chart.
    showSection(null);
  };
  const startComment = (anchor: AnnotationAnchor | null) => {
    if (anchor === null || places === null) {
      setCommentHint("That point can’t take a comment. Choose another one.");
      return;
    }
    setCommentHint(null);
    setSelectedNote(null);
    setDraft({ anchor, target: places.place(anchor)?.text ?? describeAnchor(anchor, places.axes) });
    showComments();
  };
  const figureComments =
    places === null
      ? undefined
      : {
          places,
          marks,
          style: markStyle,
          onPoint: startComment,
          onRegion: startComment,
          onSelect: (id: string) => {
            setSelectedNote(id);
            showComments();
          },
        };

  const inspector: InspectorContent = {
    comments: (
      <CommentsPanel
        view={annotations.view}
        actions={annotations.actions}
        states={states}
        // A range is chosen on the current chart, not on a version.
        axes={preview === null ? (places?.axes ?? null) : null}
        userId={userId}
        canEdit={canEdit}
        isAdmin={view.level === "manage"}
        selected={selectedNote}
        onSelect={setSelectedNote}
        draft={draft}
        onDraft={(next, created) => {
          setDraft(next);
          if (created !== undefined) setSelectedNote(created);
        }}
        showResolved={showResolved}
        onShowResolved={setShowResolved}
      />
    ),
    configure:
      chart === null || drawing === null ? (
        <LoadingSkeleton shape="table" label="Loading the chart settings" />
      ) : (
        <>
          {preview === null ? null : (
            <p className="meta preview-settings">
              Settings of version {preview.number}. Go back to the current chart to change them.
            </p>
          )}
          <ConfigurePanel
            chart={previewed?.chart ?? chart}
            columns={(previewDrawing ?? drawing).columns}
            missing={
              preview === null && drawing.result.kind === "empty" ? drawing.result.missing : []
            }
            editable={editable && preview === null}
            viewOnly={!canEdit}
            onEdit={(target, value) => onEdit({ kind: "setField", target, value })}
          />
        </>
      ),
    history:
      view.status === "not_found" ? null : (
        <HistoryPanel
          view={versions.view}
          previewing={preview?.number ?? null}
          canEdit={canEdit}
          waiting={waiting}
          onPreview={onPreview}
          onSave={versions.save}
          onRetry={versions.reload}
          onOlder={versions.loadOlder}
        />
      ),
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
        {/* Always there, so that a screen reader hears a notice that appears in it. */}
        <div role="status">
          {restored.text === null ? null : (
            <div className="restored-notice chart-message">
              <p>{restored.text}</p>
              <button
                type="button"
                className="icon-button"
                aria-label="Dismiss notice"
                onClick={restored.dismiss}
              >
                <CloseIcon />
              </button>
            </div>
          )}
        </div>
        {preview === null ? null : (
          <>
            <PreviewBanner preview={preview} onClose={showCurrent}>
              {canEdit && preview.status === "ready" ? (
                <RestoreAction
                  key={preview.number}
                  preview={preview}
                  waiting={waiting}
                  onRestored={showCurrent}
                />
              ) : null}
            </PreviewBanner>
            {previewed !== null && previewDrawing !== null ? (
              <PreviewCanvas
                key={preview.number}
                chart={previewed.chart}
                drawing={previewDrawing}
                comparison={previewed.comparison}
              />
            ) : preview.status === "loading" ? (
              <LoadingSkeleton shape="chart" label="Loading the version" />
            ) : (
              <FailedState
                title={
                  preview.status === "gone"
                    ? "This version isn’t available"
                    : "Could not load this version"
                }
                onRetry={() => openPreview(preview.number)}
              >
                Check your connection and try again.
              </FailedState>
            )}
          </>
        )}
        <div
          ref={currentRef}
          tabIndex={-1}
          className="chart-current"
          hidden={preview !== null}
          role="group"
          aria-label="Current chart"
        >
          <ChartCanvas
            covered={preview !== null}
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
            comparison={{
              ...comparison,
              revision: view.revision,
              saving: view.savingComparison,
              onSave: (value, reviewed, onOutcome) => {
                const edit = { kind: "setField", target: "comparison", value } as const;
                const result = store.edit(edit, { reviewed, onOutcome });
                return result.ok ? null : result.error;
              },
            }}
            onEdit={onEdit}
            comments={
              annotations.actions === null
                ? null
                : {
                    figure: figureComments,
                    commenting,
                    onCommenting: (on) => {
                      setCommenting(on);
                      setCommentHint(null);
                    },
                    hint: commentHint,
                  }
            }
            presence={presence.store}
          />
        </div>
      </>
    );
  }

  return (
    <AppShell
      workspaceName={workspaceName}
      title={view.chart?.title ?? "Chart"}
      status={status}
      avatars={<PresenceAvatars users={presence.users} />}
      share={share}
      links={links}
      inspector={inspector}
      openSection={openSection}
    >
      {content}
    </AppShell>
  );
}
