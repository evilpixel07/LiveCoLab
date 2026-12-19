import {
  apiSourceCreatedSchema,
  DATASET_NAME_MAX_LENGTH,
  FRANKFURTER_CURRENCIES,
  FRANKFURTER_EARLIEST_DATE,
  FRANKFURTER_MAX_QUOTES,
  frankfurterParamsSchema,
  OPEN_METEO_DAILY_VARIABLES,
  OPEN_METEO_FORECAST_DAYS_AHEAD,
  OPEN_METEO_LABELS,
  OPEN_METEO_MAX_RANGE_DAYS,
  openMeteoParamsSchema,
  type ApiProviderName,
  type ApiSourceCreated,
  type OpenMeteoVariable,
} from "@livecolab/shared";
import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { AlertIcon, CheckIcon, CloseIcon } from "../components/icons";
import { postJson, serverMessage } from "../lib/api";
import { apiSourcesPath, parseFieldErrors } from "./api";
import { FocusedSection } from "./FocusedSection";
import { CITIES, currencyLabel, latestDateText, missingText, PERIOD_DATES_NOTE } from "./source";

const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";
const GENERIC_ERROR = "Something went wrong. Try again.";

/** A UTC date `days` from today, `YYYY-MM-DD`: the server's idea of today. */
function daysFromToday(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

type Errors = Record<string, string>;

/** The message for a parameter, or for one of its items, such as one currency of a list. */
function errorFor(errors: Errors, field: string): string | undefined {
  const key = `params.${field}`;
  return errors[key] ?? Object.entries(errors).find(([path]) => path.startsWith(`${key}.`))?.[1];
}

/** Dates are checked against each other, so changing one can fix the other's error. */
const DATE_FIELDS = ["startDate", "endDate", "from", "to"];

/** The errors that still apply after an edit: those of the fields it did not change. */
function remainingErrors<T extends object>(errors: Errors, before: T, after: T): Errors {
  const changed = (Object.keys(after) as (keyof T & string)[]).filter(
    (field) => before[field] !== after[field],
  );
  const fixed = changed.some((field) => DATE_FIELDS.includes(field))
    ? [...changed, ...DATE_FIELDS]
    : changed;
  return Object.fromEntries(
    Object.entries(errors).filter(([path]) => !fixed.includes(path.split(".")[1] ?? "")),
  );
}

/** A labeled control with its hint and error, which describe it. */
function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | undefined;
  children: (props: {
    id: string;
    "aria-invalid": true | undefined;
    "aria-describedby": string | undefined;
  }) => ReactNode;
}) {
  const id = useId();
  const describedBy = [
    ...(hint === undefined ? [] : [`${id}-hint`]),
    ...(error === undefined ? [] : [`${id}-error`]),
  ].join(" ");
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {children({
        id,
        "aria-invalid": error === undefined ? undefined : true,
        "aria-describedby": describedBy === "" ? undefined : describedBy,
      })}
      {hint === undefined ? null : (
        <span id={`${id}-hint`} className="meta">
          {hint}
        </span>
      )}
      <FieldError id={`${id}-error`} error={error} />
    </div>
  );
}

function FieldError({ id, error }: { id: string; error: string | undefined }) {
  if (error === undefined) return null;
  return (
    <p id={id} className="field-error">
      <AlertIcon small />
      {error}
    </p>
  );
}

interface Weather {
  city: string;
  latitude: string;
  longitude: string;
  startDate: string;
  endDate: string;
  daily: OpenMeteoVariable[];
}

interface Rates {
  base: string;
  quotes: string[];
  from: string;
  to: string;
  group: "" | "week" | "month";
  shape: "wide" | "long";
}

const numberOf = (text: string) => (text.trim() === "" ? undefined : Number(text));

function weatherParams({ city, latitude, longitude, startDate, endDate, daily }: Weather) {
  return {
    latitude: numberOf(latitude),
    longitude: numberOf(longitude),
    ...(city === "" ? {} : { place: city }),
    startDate,
    endDate,
    daily,
  };
}

function ratesParams({ group, ...rates }: Rates) {
  return { ...rates, ...(group === "" ? {} : { group }) };
}

function WeatherFields({
  value,
  errors,
  onChange,
}: {
  value: Weather;
  errors: Errors;
  onChange: (value: Weather) => void;
}) {
  const dailyId = useId();
  const set = (change: Partial<Weather>) => onChange({ ...value, ...change });
  const dailyError = errorFor(errors, "daily");
  return (
    <>
      <div className="api-form-row">
        <Field label="City">
          {(props) => (
            <select
              {...props}
              className="field-input"
              value={value.city}
              onChange={(event) => {
                const city = CITIES.find(({ name }) => name === event.target.value);
                set(
                  city === undefined
                    ? { city: "" }
                    : {
                        city: city.name,
                        latitude: String(city.latitude),
                        longitude: String(city.longitude),
                      },
                );
              }}
            >
              <option value="">Other coordinates</option>
              {CITIES.map(({ name }) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Latitude" error={errorFor(errors, "latitude")}>
          {(props) => (
            <input
              {...props}
              className="field-input"
              inputMode="decimal"
              value={value.latitude}
              onChange={(event) => set({ latitude: event.target.value, city: "" })}
            />
          )}
        </Field>
        <Field label="Longitude" error={errorFor(errors, "longitude")}>
          {(props) => (
            <input
              {...props}
              className="field-input"
              inputMode="decimal"
              value={value.longitude}
              onChange={(event) => set({ longitude: event.target.value, city: "" })}
            />
          )}
        </Field>
      </div>
      <div className="api-form-row">
        <Field label="Start date" error={errorFor(errors, "startDate")}>
          {(props) => (
            <input
              {...props}
              type="date"
              className="field-input"
              value={value.startDate}
              onChange={(event) => set({ startDate: event.target.value })}
            />
          )}
        </Field>
        <Field
          label="End date"
          hint={`Up to ${OPEN_METEO_MAX_RANGE_DAYS} days, at most ${OPEN_METEO_FORECAST_DAYS_AHEAD} days ahead.`}
          error={errorFor(errors, "endDate")}
        >
          {(props) => (
            <input
              {...props}
              type="date"
              className="field-input"
              value={value.endDate}
              onChange={(event) => set({ endDate: event.target.value })}
            />
          )}
        </Field>
      </div>
      <fieldset
        className="api-form-choices"
        aria-describedby={dailyError === undefined ? undefined : dailyId}
      >
        <legend className="field-label">Daily values</legend>
        {OPEN_METEO_DAILY_VARIABLES.map((variable) => (
          <label key={variable} className="api-form-choice">
            <input
              type="checkbox"
              checked={value.daily.includes(variable)}
              onChange={(event) =>
                set({
                  daily: event.target.checked
                    ? [...value.daily, variable]
                    : value.daily.filter((other) => other !== variable),
                })
              }
            />
            {OPEN_METEO_LABELS[variable]}
          </label>
        ))}
        <FieldError id={dailyId} error={dailyError} />
      </fieldset>
    </>
  );
}

function RatesFields({
  value,
  errors,
  onChange,
}: {
  value: Rates;
  errors: Errors;
  onChange: (value: Rates) => void;
}) {
  const set = (change: Partial<Rates>) => onChange({ ...value, ...change });
  const currencies = useMemo(
    () => FRANKFURTER_CURRENCIES.map((code) => ({ code, label: currencyLabel(code) })),
    [],
  );
  const full = value.quotes.length >= FRANKFURTER_MAX_QUOTES;
  return (
    <>
      <div className="api-form-row">
        <Field label="Base currency" error={errorFor(errors, "base")}>
          {(props) => (
            <select
              {...props}
              className="field-input"
              value={value.base}
              onChange={(event) => set({ base: event.target.value })}
            >
              {currencies.map(({ code, label }) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field
          label="Add a quote currency"
          hint={`Up to ${FRANKFURTER_MAX_QUOTES}. ${full ? "Remove one to add another." : "Each is priced in the base."}`}
          error={errorFor(errors, "quotes")}
        >
          {(props) => (
            <select
              {...props}
              className="field-input"
              value=""
              disabled={full}
              onChange={(event) => set({ quotes: [...value.quotes, event.target.value] })}
            >
              <option value="">Choose a currency</option>
              {currencies
                .filter(({ code }) => code !== value.base && !value.quotes.includes(code))
                .map(({ code, label }) => (
                  <option key={code} value={code}>
                    {label}
                  </option>
                ))}
            </select>
          )}
        </Field>
      </div>
      {value.quotes.length === 0 ? null : (
        <ul className="step-chips" aria-label="Quote currencies">
          {value.quotes.map((code) => (
            <li key={code} className="step-chip">
              <span>{currencyLabel(code)}</span>
              <button
                type="button"
                className="step-chip-remove"
                aria-label={`Remove ${code}`}
                onClick={() => set({ quotes: value.quotes.filter((other) => other !== code) })}
              >
                <CloseIcon small />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="api-form-row">
        <Field label="Start date" error={errorFor(errors, "from")}>
          {(props) => (
            <input
              {...props}
              type="date"
              className="field-input"
              min={FRANKFURTER_EARLIEST_DATE}
              value={value.from}
              onChange={(event) => set({ from: event.target.value })}
            />
          )}
        </Field>
        <Field
          label="End date"
          hint="Up to 1 year. A date still to come is fine: Refresh adds new days as they are published."
          error={errorFor(errors, "to")}
        >
          {(props) => (
            <input
              {...props}
              type="date"
              className="field-input"
              value={value.to}
              onChange={(event) => set({ to: event.target.value })}
            />
          )}
        </Field>
      </div>
      <div className="api-form-row">
        <Field
          label="One rate per"
          {...(value.group === "" ? {} : { hint: PERIOD_DATES_NOTE })}
          error={errorFor(errors, "group")}
        >
          {(props) => (
            <select
              {...props}
              className="field-input"
              value={value.group}
              onChange={(event) => set({ group: event.target.value as Rates["group"] })}
            >
              <option value="">Day</option>
              <option value="week">Week</option>
              <option value="month">Month</option>
            </select>
          )}
        </Field>
        <Field label="Table" error={errorFor(errors, "shape")}>
          {(props) => (
            <select
              {...props}
              className="field-input"
              value={value.shape}
              onChange={(event) => set({ shape: event.target.value as Rates["shape"] })}
            >
              <option value="wide">A column per currency</option>
              <option value="long">A row per date and currency</option>
            </select>
          )}
        </Field>
      </div>
    </>
  );
}

/**
 * Connects a public API as a new dataset (DESIGN.md: Import and API connection; DATA-05, DATA-06):
 * a provider, its parameters checked here with the server's own schemas, and an optional name.
 * Errors show next to their field, and everything entered stays after a failure.
 */
export function ApiSourceForm({
  workspaceId,
  onCreated,
}: {
  workspaceId: string;
  onCreated: (created: ApiSourceCreated) => void;
}) {
  const { setUser } = useAuth();
  const [provider, setProvider] = useState<ApiProviderName>("frankfurter");
  const [rates, setRates] = useState<Rates>(() => ({
    base: "EUR",
    quotes: ["USD", "GBP"],
    from: daysFromToday(-90),
    to: daysFromToday(0),
    group: "",
    shape: "wide",
  }));
  const [weather, setWeather] = useState<Weather>(() => ({
    city: "London",
    latitude: "51.51",
    longitude: "-0.13",
    startDate: daysFromToday(-30),
    endDate: daysFromToday(0),
    daily: ["temperature_2m_max", "temperature_2m_min", "precipitation_sum"],
  }));
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFailure(null);
    const params = provider === "frankfurter" ? ratesParams(rates) : weatherParams(weather);
    const schema = provider === "frankfurter" ? frankfurterParamsSchema : openMeteoParamsSchema;
    const checked = schema.safeParse(params);
    if (!checked.success) {
      const found: Errors = {};
      for (const issue of checked.error.issues) {
        found[["params", ...issue.path.map(String)].join(".")] ??= issue.message;
      }
      setErrors(found);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const { status, body } = await postJson(apiSourcesPath(workspaceId), {
        provider,
        params: checked.data,
        ...(name.trim() === "" ? {} : { name: name.trim() }),
      });
      const created = status === 201 ? apiSourceCreatedSchema.safeParse(body).data : undefined;
      if (created !== undefined) {
        onCreated(created);
        return;
      }
      if (status === 401) setUser(null);
      const fields = status === 400 ? parseFieldErrors(body) : {};
      setErrors(fields);
      if (Object.keys(fields).length === 0) setFailure(serverMessage(body, GENERIC_ERROR));
    } catch {
      setFailure(NETWORK_ERROR);
    }
    setBusy(false);
  }

  return (
    <form className="api-form" aria-label="Public API" noValidate onSubmit={(e) => void submit(e)}>
      <Field label="Data">
        {(props) => (
          <select
            {...props}
            className="field-input"
            value={provider}
            onChange={(event) => {
              setProvider(event.target.value as ApiProviderName);
              setErrors({});
              setFailure(null);
            }}
          >
            <option value="frankfurter">Exchange rates (Frankfurter)</option>
            <option value="open_meteo">Weather (Open-Meteo)</option>
          </select>
        )}
      </Field>
      {provider === "frankfurter" ? (
        <RatesFields
          value={rates}
          errors={errors}
          onChange={(next) => {
            setErrors(remainingErrors(errors, rates, next));
            setFailure(null);
            setRates(next);
          }}
        />
      ) : (
        <WeatherFields
          value={weather}
          errors={errors}
          onChange={(next) => {
            setErrors(remainingErrors(errors, weather, next));
            setFailure(null);
            setWeather(next);
          }}
        />
      )}
      <Field
        label="Dataset name (optional)"
        hint="Left empty, the dataset is named after the data and its dates."
        error={errors.name}
      >
        {(props) => (
          <input
            {...props}
            className="field-input"
            value={name}
            maxLength={DATASET_NAME_MAX_LENGTH}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      {failure === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>Nothing was created. {failure}</p>
        </div>
      )}
      <div className="import-actions">
        <button type="submit" className="button button-primary" aria-disabled={busy || undefined}>
          {busy ? "Getting the data…" : "Create dataset"}
        </button>
      </div>
    </form>
  );
}

/** What the provider returned: the row count, the latest date, and anything missing (D47). */
export function ApiSourceResult({
  created: { dataset, source },
  onClose,
  onCreateChart,
}: {
  created: ApiSourceCreated;
  onClose: () => void;
  onCreateChart: (datasetId: string) => void;
}) {
  const partial = source.missing.length > 0;
  const latest = latestDateText(source);
  const rows = `${dataset.rowCount.toLocaleString()} ${dataset.rowCount === 1 ? "row" : "rows"}`;
  return (
    <FocusedSection
      title={partial ? "Dataset created, with some currencies missing" : "Dataset created"}
      tone={partial ? "warning" : "success"}
    >
      <p className="import-result-line">
        {partial ? <AlertIcon small /> : <CheckIcon small />}
        <span>
          {rows} and {dataset.columns.length} columns in “{dataset.name}”.
          {latest === null ? "" : ` ${latest}.`}
        </span>
      </p>
      {partial ? <p>{missingText(source.missing)}</p> : null}
      {source.group === null ? null : <p className="meta">{PERIOD_DATES_NOTE}</p>}
      <div className="import-actions">
        <button type="button" className="button" onClick={onClose}>
          Back to datasets
        </button>
        <Link
          className="button"
          to={`?${new URLSearchParams({ dataset: dataset.id }).toString()}`}
          onClick={onClose}
        >
          Open dataset
        </Link>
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
