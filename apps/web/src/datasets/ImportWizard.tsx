import {
  alreadyConfirmedSchema,
  type ApiSourceCreated,
  DATASET_NAME_MAX_LENGTH,
  UPLOAD_RATE_LIMIT,
  type ImportAcknowledgement,
  type ImportConfirmBody,
  type ImportConfirmResponse,
  type ImportIssue,
} from "@livecolab/shared";
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { chartPath } from "../charts/api";
import { AlertIcon, CheckIcon } from "../components/icons";
import { getJson, postForm, postJson, serverMessage } from "../lib/api";
import {
  baseName,
  confirmPath,
  datasetPath,
  describeMapping,
  fieldError,
  FILE_TYPES,
  parseConfirmationRequired,
  parseDatasetChanged,
  parseImported,
  parseLatest,
  parsePreview,
  parseRejected,
  uploadsPath,
  type FileType,
  type LatestDataset,
  type RejectedReport,
  type UploadPreview,
} from "./api";
import { ApiSourceForm, ApiSourceResult } from "./ApiSourceForm";
import { FocusedSection } from "./FocusedSection";
import { ImportPreview, needsDateOrder, type ColumnChoice } from "./ImportPreview";

const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";
// A confirm whose answer was lost may have imported; resending the same request is safe (D40).
const LOST_ANSWER =
  "The answer to your import did not arrive, so it may have gone through. Try again sends the same request: the server answers it without importing twice.";
const GENERIC_ERROR = "Something went wrong. Try again.";

/** The dataset whose data the wizard replaces, at the revision the editor is looking at. */
export interface ReplaceTarget {
  id: string;
  name: string;
  revision: number;
  chartCount: number;
}

/** What Retry keeps: the file type, the sheet, the type choices by column name, and the name. */
interface Selections {
  fileType: FileType;
  sheet?: string;
  overrides: Record<string, ColumnChoice>;
  name?: string;
}

type Result =
  | { kind: "imported"; response: ImportConfirmResponse }
  | { kind: "rejected"; report: RejectedReport }
  | { kind: "failed"; title: string; message: string; action: "Upload again" };

const chartsText = (count: number) =>
  `${count.toLocaleString()} ${count === 1 ? "chart" : "charts"}`;

type Step =
  | { kind: "choose" }
  | { kind: "preview"; upload: UploadPreview; file: File }
  | { kind: "result"; result: Result }
  | { kind: "connected"; created: ApiSourceCreated };

const rowsText = (count: number) => `${count.toLocaleString()} ${count === 1 ? "row" : "rows"}`;

const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dateTimeFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "medium",
});

function IssueList({ issues }: { issues: readonly ImportIssue[] }) {
  return (
    <ul className="import-issues">
      {issues.map((issue, index) => (
        <li key={index} className={`import-issue import-issue-${issue.severity}`}>
          <AlertIcon small />
          <div>
            <p>{issue.message}</p>
            {issue.values === undefined || issue.values.length === 0 ? null : (
              <p className="meta">
                Values: {issue.values.map((value) => `“${value}”`).join(", ")}
                {issue.rowCount !== undefined && issue.rowCount > issue.values.length
                  ? ` and more (${issue.rowCount.toLocaleString()} rows)`
                  : ""}
              </p>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * The values a confirm would lose (D38), each with how many rows it affects, the column, and
 * examples, and for a column issue a way back to that column's type or date order choice.
 */
function LossList({
  issues,
  columns,
  onFix,
}: {
  issues: readonly ImportIssue[];
  columns: readonly string[];
  onFix: (columnIndex: number) => void;
}) {
  return (
    <ul className="import-issues">
      {issues.map((issue, index) => {
        const column = issue.column === undefined ? -1 : columns.indexOf(issue.column);
        const count = issue.rowCount ?? issue.rows?.length;
        const facts = [
          ...(issue.column === undefined ? [] : [`Column “${issue.column}”`]),
          ...(count === undefined ? [] : [`${rowsText(count)} affected`]),
          ...(issue.values === undefined || issue.values.length === 0
            ? []
            : [`Examples: ${issue.values.map((value) => `“${value}”`).join(", ")}`]),
        ];
        return (
          <li key={index} className="import-issue import-issue-warning">
            <AlertIcon small />
            <div className="import-loss">
              <p>{issue.message}</p>
              <p className="meta">{facts.join(" · ")}</p>
              {column < 0 ? (
                issue.code === "extra_values" ? (
                  <p className="meta">To keep these values, add their columns to the file.</p>
                ) : null
              ) : (
                <button type="button" className="button" onClick={() => onFix(column)}>
                  Change “{issue.column}”
                </button>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The import wizard (DESIGN.md: Import): choose the source and file, preview the first rows with
 * suggested column types to change and the findings next to their rows, confirm (listing any
 * values that would be lost first, D38), and read the result. A rejected or failed import offers
 * Retry, which keeps the file type, sheet, and type choices. With `replace`, the upload replaces
 * that dataset's data, only if it is still at the revision shown (D40). Choosing Public API
 * instead of a file connects a weather or exchange-rate source as a new dataset.
 */
export function ImportWizard({
  workspaceId,
  replace,
  onClose,
  onImported,
  onCreateChart,
}: {
  workspaceId: string;
  replace?: ReplaceTarget;
  onClose: () => void;
  onImported: () => void;
  onCreateChart: (datasetId: string) => void;
}) {
  const { setUser } = useAuth();
  const [step, setStep] = useState<Step>({ kind: "choose" });
  const [source, setSource] = useState<"file" | "api">("file");
  const [selections, setSelections] = useState<Selections>({ fileType: "csv", overrides: {} });
  const [choices, setChoices] = useState<ColumnChoice[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<"uploading" | "importing" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | undefined>();
  const [orderErrors, setOrderErrors] = useState<Record<number, string>>({});
  const [toAcknowledge, setToAcknowledge] = useState<ImportIssue[] | null>(null);
  const [expectedRevision, setExpectedRevision] = useState(replace?.revision);
  const [latest, setLatest] = useState<LatestDataset | null>(null);
  // The last confirm sent, resent as it was after a lost response: the server answers a repeat
  // from its receipt instead of importing again.
  const [lastBody, setLastBody] = useState<ImportConfirmBody | null>(null);
  const fileId = useId();
  const typeId = useId();
  const nameId = useId();
  const sheetId = useId();

  function finish(result: Result) {
    setStep({ kind: "result", result });
    setBusy(null);
  }

  async function upload(file: File, sheet: string | undefined, keepName = false) {
    setBusy("uploading");
    clearConfirmation();
    const form = new FormData();
    // The server reads the sheet field before the file, and takes one only with a workbook.
    if (sheet !== undefined && /\.xlsx?$/i.test(file.name)) form.append("sheet", sheet);
    form.append("file", file);
    try {
      const { status, body } = await postForm(uploadsPath(workspaceId), form);
      if (status === 401) {
        setUser(null);
        return;
      }
      const preview = status === 201 ? parsePreview(body) : null;
      if (preview !== null) {
        setChoices(
          preview.columns.map(
            (column) =>
              selections.overrides[column.name] ?? {
                type: column.type,
                ...(column.dateOrder === null || column.dateOrder === undefined
                  ? {}
                  : { dateOrder: column.dateOrder }),
              },
          ),
        );
        setSelections((current) => ({
          ...current,
          ...(preview.sheet === undefined ? {} : { sheet: preview.sheet }),
        }));
        // Another sheet of the same file keeps the name typed so far.
        if (!keepName) {
          setName(selections.name ?? baseName(preview.fileName).slice(0, DATASET_NAME_MAX_LENGTH));
        }
        setNameError(undefined);
        setOrderErrors({});
        setLatest(null);
        setStep({ kind: "preview", upload: preview, file });
        setBusy(null);
        return;
      }
      const report = status === 422 ? parseRejected(body) : null;
      if (report !== null) {
        finish({ kind: "rejected", report });
        return;
      }
      setError(serverMessage(body, GENERIC_ERROR));
    } catch {
      setError(NETWORK_ERROR);
    }
    setBusy(null);
  }

  /**
   * Forgets the acknowledgements and any request waiting to be resent: they belong to the file,
   * sheet, and column choices they were made for, and any of those changing voids them.
   */
  function clearConfirmation() {
    setToAcknowledge(null);
    setLastBody(null);
    setError(null);
  }

  /** Leaves the lost-values list for the column's date order or type choice. */
  function fixColumn(index: number) {
    setToAcknowledge(null);
    window.requestAnimationFrame(() => {
      const target =
        document.getElementById(`column-order-${index}`) ??
        document.getElementById(`column-type-${index}`);
      target?.focus();
    });
  }

  function changeChoice(index: number, choice: ColumnChoice) {
    if (step.kind !== "preview") return;
    const column = step.upload.columns[index];
    setChoices((current) => current.map((old, at) => (at === index ? choice : old)));
    setOrderErrors(({ [index]: _, ...rest }) => rest);
    clearConfirmation();
    if (column !== undefined) {
      setSelections((current) => ({
        ...current,
        overrides: { ...current.overrides, [column.name]: choice },
      }));
    }
  }

  async function loadLatest(datasetId: string) {
    try {
      const [meta, rows] = await Promise.all([
        getJson(datasetPath(datasetId)),
        getJson(`${datasetPath(datasetId)}/rows?limit=5`),
      ]);
      const found = meta.status === 200 && rows.status === 200;
      setLatest(found ? parseLatest(meta.body, rows.body) : null);
      if (!found) setError(GENERIC_ERROR);
    } catch {
      setError(NETWORK_ERROR);
    }
  }

  async function send(body: ImportConfirmBody) {
    if (step.kind !== "preview" || busy !== null) return;
    setBusy("importing");
    setError(null);
    setLastBody(body);
    try {
      const { status, body: answer } = await postJson(confirmPath(step.upload.id), body);
      if (status === 401) {
        setUser(null);
        return;
      }
      const response = status === 200 || status === 201 ? parseImported(answer) : null;
      if (response !== null) {
        onImported();
        finish({ kind: "imported", response });
        return;
      }
      setBusy(null);
      setLastBody(null);
      if (status === 409) {
        const issues = parseConfirmationRequired(answer);
        if (issues !== null) {
          setToAcknowledge(issues);
          return;
        }
        const confirmed = alreadyConfirmedSchema.safeParse(answer).data;
        if (confirmed !== undefined) {
          finish({
            kind: "failed",
            title: "This upload was already imported",
            message:
              "An earlier confirm of this upload went through with other choices; its dataset is on the Datasets screen. To import the file with these choices, upload it again.",
            action: "Upload again",
          });
          return;
        }
        const revision = parseDatasetChanged(answer);
        if (revision !== null && replace !== undefined) {
          setToAcknowledge(null);
          await loadLatest(replace.id);
          return;
        }
      }
      if (status === 400) {
        const fields: Record<number, string> = {};
        step.upload.columns.forEach((_, index) => {
          const message = fieldError(answer, `columns.${index}.dateOrder`);
          if (message !== undefined) fields[index] = message;
        });
        setOrderErrors(fields);
        setNameError(fieldError(answer, "name"));
        if (Object.keys(fields).length > 0 || fieldError(answer, "name") !== undefined) return;
      }
      if (status === 404 || status === 410) {
        finish({
          kind: "failed",
          title: "This upload has expired",
          message:
            "Uploads are kept for 30 minutes before they are imported. Upload the file again to import it.",
          action: "Upload again",
        });
        return;
      }
      setError(serverMessage(answer, GENERIC_ERROR));
    } catch {
      // The import may have happened with its answer lost; "Try again" resends this request.
      setBusy(null);
      setError(LOST_ANSWER);
    }
  }

  function confirm(acknowledge: ImportIssue[] = [], revision = expectedRevision) {
    if (step.kind !== "preview") return;
    const missing: Record<number, string> = {};
    choices.forEach((choice, index) => {
      if (needsDateOrder(step.upload, index, choice) && choice.dateOrder === undefined) {
        missing[index] =
          `Choose whether dates in “${step.upload.columns[index]?.name ?? ""}” are day/month/year or month/day/year.`;
      }
    });
    setOrderErrors(missing);
    const trimmed = name.trim();
    const badName =
      replace === undefined && (trimmed === "" || trimmed.length > DATASET_NAME_MAX_LENGTH);
    setNameError(
      badName
        ? trimmed === ""
          ? "Enter a name."
          : `Use at most ${DATASET_NAME_MAX_LENGTH} characters.`
        : undefined,
    );
    if (Object.keys(missing).length > 0 || badName) return;
    setSelections((current) => ({ ...current, name: trimmed }));
    void send({
      columns: choices.map((choice) =>
        choice.type === "date" && choice.dateOrder !== undefined
          ? { type: "date", dateOrder: choice.dateOrder }
          : { type: choice.type },
      ),
      // The server lists only issues that need acknowledging, all of confirmable codes.
      acknowledge: acknowledge.map((issue): ImportAcknowledgement => ({
        code: issue.code as ImportAcknowledgement["code"],
        ...(issue.column === undefined ? {} : { column: issue.column }),
      })),
      ...(replace === undefined
        ? { name: trimmed }
        : { replaceDatasetId: replace.id, expectedDatasetRevision: revision ?? 1 }),
    });
  }

  function retry() {
    setError(null);
    setLastBody(null);
    setStep({ kind: "choose" });
  }

  const title = replace === undefined ? "Import data" : `Replace data of “${replace.name}”`;
  const feedback =
    error === null ? null : (
      <div className="form-error" role="alert">
        <AlertIcon />
        <p>{error}</p>
        {lastBody === null ? null : (
          <button type="button" className="button" onClick={() => void send(lastBody)}>
            Try again
          </button>
        )}
      </div>
    );

  let body: ReactNode;
  if (step.kind === "choose") {
    const accept = FILE_TYPES[selections.fileType].accept;
    body = (
      <div className="import-choose">
        <fieldset className="import-sources">
          <legend className="field-label">Source</legend>
          <label className="import-source">
            <input
              type="radio"
              name="source"
              value="file"
              checked={source === "file"}
              onChange={() => setSource("file")}
            />
            <span>
              <span className="import-source-title">File</span>
              <span className="meta">CSV, JSON, or Excel, up to 10 MB and 50,000 rows</span>
            </span>
          </label>
          {replace === undefined ? (
            <label className="import-source">
              <input
                type="radio"
                name="source"
                value="api"
                checked={source === "api"}
                onChange={() => {
                  setSource("api");
                  setError(null);
                }}
              />
              <span>
                <span className="import-source-title">Public API</span>
                <span className="meta">Exchange rates or weather, refreshed when you choose</span>
              </span>
            </label>
          ) : null}
        </fieldset>
        {source === "api" ? (
          <ApiSourceForm
            workspaceId={workspaceId}
            onCreated={(created) => {
              onImported();
              setStep({ kind: "connected", created });
            }}
          />
        ) : (
          <>
            <div className="import-file-fields">
              <div className="field">
                <label className="field-label" htmlFor={typeId}>
                  File type
                </label>
                <select
                  id={typeId}
                  className="field-input"
                  value={selections.fileType}
                  onChange={(event) => {
                    const fileType = event.target.value as FileType;
                    setSelections(({ sheet, ...current }) => ({
                      ...current,
                      fileType,
                      ...(fileType === "excel" && sheet !== undefined ? { sheet } : {}),
                    }));
                  }}
                >
                  {(Object.keys(FILE_TYPES) as FileType[]).map((type) => (
                    <option key={type} value={type}>
                      {FILE_TYPES[type].label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label className="field-label" htmlFor={fileId}>
                  File
                </label>
                <input
                  id={fileId}
                  className="import-file-input"
                  type="file"
                  accept={accept}
                  disabled={busy !== null}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    if (file !== undefined) {
                      void upload(
                        file,
                        selections.fileType === "excel" ? selections.sheet : undefined,
                      );
                    }
                  }}
                />
              </div>
            </div>
            {selections.fileType === "excel" && selections.sheet !== undefined ? (
              <p className="meta import-kept-sheet">
                Reads the sheet “{selections.sheet}”, as before.{" "}
                <button
                  type="button"
                  className="button"
                  onClick={() => setSelections(({ sheet: _, ...current }) => current)}
                >
                  Read the first sheet
                </button>
              </p>
            ) : null}
            <p className="meta" role="status">
              {busy === "uploading" ? "Uploading and checking the file…" : null}
            </p>
            {feedback}
          </>
        )}
      </div>
    );
  } else if (step.kind === "preview") {
    const { upload: preview, file } = step;
    const fileIssues = preview.issues.filter(
      (issue) => issue.code !== "type_mismatch" && issue.code !== "number_precision",
    );
    const changed = preview.columns.some((column, index) => choices[index]?.type !== column.type);
    body = (
      <div className="import-preview">
        <div className="import-preview-head">
          <p>
            <strong>{preview.fileName}</strong>{" "}
            <span className="meta">
              {preview.rowCount.toLocaleString()} rows, {preview.columns.length} columns. Kept until{" "}
              {timeFormat.format(new Date(preview.expiresAt))}.
            </span>
          </p>
          {preview.sheets === undefined ? null : (
            <div className="field">
              <label className="field-label" htmlFor={sheetId}>
                Sheet
              </label>
              <select
                id={sheetId}
                className="field-input"
                aria-describedby={`${sheetId}-hint`}
                value={preview.sheet}
                disabled={busy !== null}
                onChange={(event) => {
                  const sheet = event.target.value;
                  setSelections((current) => ({ ...current, sheet }));
                  void upload(file, sheet, true);
                }}
              >
                {preview.sheets.map((sheet) => (
                  <option key={sheet} value={sheet}>
                    {sheet}
                  </option>
                ))}
              </select>
              <p id={`${sheetId}-hint`} className="meta">
                Another sheet uploads the file again, which counts toward your{" "}
                {UPLOAD_RATE_LIMIT.burst} uploads per hour.
              </p>
            </div>
          )}
          {replace === undefined ? (
            <div className="field">
              <label className="field-label" htmlFor={nameId}>
                Dataset name
              </label>
              <input
                id={nameId}
                className="field-input"
                value={name}
                maxLength={DATASET_NAME_MAX_LENGTH}
                aria-invalid={nameError === undefined ? undefined : true}
                aria-describedby={nameError === undefined ? undefined : `${nameId}-error`}
                onChange={(event) => setName(event.target.value)}
              />
              {nameError === undefined ? null : (
                <p id={`${nameId}-error`} className="field-error">
                  <AlertIcon small />
                  {nameError}
                </p>
              )}
            </div>
          ) : (
            <p className="import-replace-summary">
              Replaces every row of <strong>“{replace.name}”</strong>, used by{" "}
              {chartsText(replace.chartCount)}.{" "}
              {replace.chartCount === 0
                ? ""
                : replace.chartCount === 1
                  ? "That chart shows the new data. "
                  : "Those charts show the new data. "}
              <span className="meta">You are replacing revision {replace.revision}.</span>
            </p>
          )}
        </div>
        {fileIssues.length === 0 ? null : (
          <section aria-label="Findings in the file">
            <IssueList issues={fileIssues} />
          </section>
        )}
        <p className="meta">
          Check each column’s type. Cells that would be left empty are marked under their row
          {changed ? "; every row is checked again when you import" : ""}.
        </p>
        <ImportPreview
          upload={preview}
          choices={choices}
          orderErrors={orderErrors}
          onChange={changeChoice}
        />
        {toAcknowledge === null ? null : (
          <FocusedSection title="Some values would be lost" tone="warning">
            <p>
              With these column types and date orders, the values below would be left empty or
              dropped. Change a column to keep them, or import anyway.
            </p>
            <LossList
              issues={toAcknowledge}
              columns={preview.columns.map((column) => column.name)}
              onFix={fixColumn}
            />
            <div className="import-actions">
              <button type="button" className="button" onClick={() => setToAcknowledge(null)}>
                Back to preview
              </button>
              <button
                type="button"
                className="button button-primary"
                aria-disabled={busy !== null || undefined}
                onClick={() => confirm(toAcknowledge)}
              >
                {busy === "importing" ? "Importing…" : "Import anyway"}
              </button>
            </div>
          </FocusedSection>
        )}
        {latest === null ? null : (
          <FocusedSection title="This dataset changed since you opened it" tone="warning">
            <p>
              Someone changed “{latest.name}” while you were reviewing this file. It is now at
              revision {latest.revision}, updated{" "}
              <time dateTime={latest.updatedAt}>
                {dateTimeFormat.format(new Date(latest.updatedAt))}
              </time>
              , with {rowsText(latest.rowCount)}. Its first rows are below. Confirm again to replace
              this revision with your file.
            </p>
            <div className="preview-table-wrap">
              <table className="data-table">
                <caption className="visually-hidden">Latest rows of {latest.name}</caption>
                <thead>
                  <tr>
                    {latest.columns.map((column) => (
                      <th key={column.id} scope="col">
                        {column.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {latest.rows.map((row, index) => (
                    <tr key={index}>
                      {latest.columns.map((column) => (
                        <td key={column.id}>{String(row[column.id] ?? "")}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="import-actions">
              <button type="button" className="button" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="button button-primary"
                aria-disabled={busy !== null || undefined}
                onClick={() => {
                  setExpectedRevision(latest.revision);
                  setLatest(null);
                  confirm([], latest.revision);
                }}
              >
                Confirm replace again
              </button>
            </div>
          </FocusedSection>
        )}
        {feedback}
        {/* While a lost answer can be resent, only the identical request is offered. */}
        {toAcknowledge !== null ||
        latest !== null ||
        (lastBody !== null && error !== null) ? null : (
          <div className="import-actions">
            <button type="button" className="button" onClick={retry}>
              Choose another file
            </button>
            <button
              type="button"
              className="button button-primary"
              aria-disabled={busy !== null || undefined}
              onClick={() => confirm()}
            >
              {busy === "importing"
                ? "Importing…"
                : replace === undefined
                  ? `Import ${preview.rowCount.toLocaleString()} rows`
                  : "Replace data"}
            </button>
          </div>
        )}
      </div>
    );
  } else if (step.kind === "connected") {
    body = (
      <ApiSourceResult created={step.created} onClose={onClose} onCreateChart={onCreateChart} />
    );
  } else {
    body = (
      <ImportResult
        workspaceId={workspaceId}
        result={step.result}
        onRetry={retry}
        onClose={onClose}
        onCreateChart={onCreateChart}
      />
    );
  }

  return (
    <section className="import-wizard" aria-labelledby="import-title">
      <div className="import-wizard-head">
        <h2 id="import-title" className="panel-title">
          {title}
        </h2>
        {step.kind === "result" || step.kind === "connected" ? null : (
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
        )}
      </div>
      {body}
    </section>
  );
}

/** The import's outcome (DESIGN.md: a readable import result, and Retry when it applies). */
function ImportResult({
  workspaceId,
  result,
  onRetry,
  onClose,
  onCreateChart,
}: {
  workspaceId: string;
  result: Result;
  onRetry: () => void;
  onClose: () => void;
  onCreateChart: (datasetId: string) => void;
}) {
  if (result.kind === "imported") {
    const { dataset, report, affectedCharts } = result.response;
    const partial = report.status === "partial";
    return (
      <FocusedSection
        title={partial ? "Imported with warnings" : "Import succeeded"}
        tone={partial ? "warning" : "success"}
      >
        <p className="import-result-line">
          {partial ? <AlertIcon small /> : <CheckIcon small />}
          <span>
            {rowsText(dataset.rowCount)} and {dataset.columns.length} columns in “{dataset.name}”.
          </span>
        </p>
        {report.issues.length === 0 ? null : <IssueList issues={report.issues} />}
        {affectedCharts.length === 0 ? null : (
          <div>
            <p>These charts use columns that changed; redo their settings:</p>
            <ul className="import-affected">
              {affectedCharts.map((chart) => (
                <li key={chart.id}>
                  <Link to={chartPath(workspaceId, chart.id)}>{chart.title}</Link>
                  <span className="meta">
                    {" "}
                    {chart.mappings.map((mapping) => describeMapping(mapping)).join("; ")}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="import-actions">
          <button type="button" className="button" onClick={onClose}>
            Back to datasets
          </button>
          <button
            type="button"
            className="button button-primary"
            onClick={() => onCreateChart(dataset.id)}
          >
            Create chart
          </button>
        </div>
      </FocusedSection>
    );
  }
  const rejected = result.kind === "rejected";
  return (
    <FocusedSection title={rejected ? "Import rejected" : result.title} tone="danger">
      <p>{rejected ? `Nothing was imported from ${result.report.fileName}.` : result.message}</p>
      {rejected ? <IssueList issues={result.report.issues} /> : null}
      <div className="import-actions">
        <button type="button" className="button" onClick={onClose}>
          Back to datasets
        </button>
        <button type="button" className="button button-primary" onClick={onRetry}>
          {rejected ? "Retry" : result.action}
        </button>
      </div>
    </FocusedSection>
  );
}
