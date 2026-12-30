import { APP_NAME } from "@livecolab/shared";
import { useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { AlertIcon, CheckIcon } from "../components/icons";
import { returnPath, withNext } from "../invites/api";
import { WORKSPACES_PATH, useAuth } from "./AuthContext";
import { LiveStage } from "./LiveStage";
import { startSession } from "./session";
import { checkDisplayName, checkEmail, checkPassword } from "./validation";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";

interface FieldSpec<K extends string> {
  name: K;
  label: string;
  type: "email" | "password" | "text";
  autoComplete: string;
  hint?: string;
  /** Ticks the hint once the value passes `check`. */
  tickHint?: boolean;
  check: (value: string) => string | undefined;
}

type Values<K extends string> = Record<K, string>;
type Errors<K extends string> = Partial<Record<K, string>>;

function firstError<K extends string>(fields: readonly FieldSpec<K>[], errors: Errors<K>) {
  return fields.find((field) => errors[field.name] !== undefined);
}

/** Reads the server's `fields` map, keeping only this form's fields and the form-level `_`. */
function serverFieldErrors<K extends string>(
  fields: readonly FieldSpec<K>[],
  body: unknown,
): { errors: Errors<K>; form?: string } | null {
  if (typeof body !== "object" || body === null || !("fields" in body)) return null;
  const map: unknown = body.fields;
  if (typeof map !== "object" || map === null) return null;
  const entries = map as Record<string, unknown>;
  const errors: Errors<K> = {};
  for (const field of fields) {
    const message = entries[field.name];
    if (typeof message === "string") errors[field.name] = message;
  }
  const form = typeof entries._ === "string" ? entries._ : undefined;
  return { errors, form };
}

/** The invite page to return to after signing in or registering, from `?next=`. */
function useInviteReturnPath(): string | null {
  const [searchParams] = useSearchParams();
  return returnPath(searchParams.get("next"));
}

function serverMessage(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("message" in body)) return undefined;
  return typeof body.message === "string" ? body.message : undefined;
}

/**
 * One form with persistent labels, inline errors, and one primary action, in front of a live picture
 * of the product that follows what the visitor does. Fields are checked on submit and again as they change once they show an
 * error; server `fields` errors appear next to the same fields.
 */
function AuthForm<K extends string>({
  title,
  headline,
  line,
  fields,
  submitLabel,
  busyLabel,
  endpoint,
  footer,
}: {
  title: string;
  /** The large words on the picture, and what to try there. */
  headline: string;
  line: string;
  fields: readonly FieldSpec<K>[];
  submitLabel: string;
  busyLabel: string;
  endpoint: "/api/auth/register" | "/api/auth/login";
  footer: ReactNode;
}) {
  const { user, setUser, sessionNotice } = useAuth();
  const [values, setValues] = useState(
    () => Object.fromEntries(fields.map((field) => [field.name, ""])) as Values<K>,
  );
  const [errors, setErrors] = useState<Errors<K>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [passwordShown, setPasswordShown] = useState(false);
  // What the picture reacts to: keys typed, and forms refused.
  const [keys, setKeys] = useState(0);
  const [refusals, setRefusals] = useState(0);
  const cover = useRef<HTMLElement>(null);
  const inputs = useRef(new Map<K, HTMLInputElement>());
  const returnTo = useInviteReturnPath();

  if (user) {
    // Invite links come back to the invite; everything else lands on the workspaces.
    return <Navigate to={returnTo ?? WORKSPACES_PATH} replace />;
  }

  function showErrors(next: Errors<K>) {
    setRefusals((count) => count + 1);
    setErrors(next);
    const first = firstError(fields, next);
    if (first !== undefined) inputs.current.get(first.name)?.focus();
  }

  function change(field: FieldSpec<K>, value: string) {
    setValues((current) => ({ ...current, [field.name]: value }));
    setKeys((count) => count + 1);
    if (errors[field.name] !== undefined) {
      setErrors((current) => ({ ...current, [field.name]: field.check(value) }));
    }
  }

  function blur(field: FieldSpec<K>) {
    // Leaving a field the user typed in checks it; tabbing past an empty field does not.
    const value = values[field.name];
    if (value !== "") setErrors((current) => ({ ...current, [field.name]: field.check(value) }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const checked: Errors<K> = {};
    for (const field of fields) {
      const message = field.check(values[field.name]);
      if (message !== undefined) checked[field.name] = message;
    }
    setFormError(null);
    if (firstError(fields, checked) !== undefined) {
      showErrors(checked);
      return;
    }
    setErrors({});
    // Browsers offer to save a password only from a password field.
    setPasswordShown(false);
    setSubmitting(true);
    try {
      const {
        user: signedIn,
        response: { status, body },
      } = await startSession(endpoint, values);
      if (signedIn !== null) {
        // The signed-in state sends this screen to the user's workspace.
        setUser(signedIn);
        return;
      }
      const fromServer = serverFieldErrors(fields, body);
      if (fromServer !== null) {
        if (fromServer.form !== undefined) setFormError(fromServer.form);
        showErrors(fromServer.errors);
        return;
      }
      setRefusals((count) => count + 1);
      if (status === 401 || status === 429) {
        // The generic invalid-credentials and rate-limit messages are shown as the server wrote them.
        setFormError(serverMessage(body) ?? GENERIC_ERROR);
      } else {
        setFormError(GENERIC_ERROR);
      }
    } catch {
      setRefusals((count) => count + 1);
      setFormError(NETWORK_ERROR);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-live">
      <section ref={cover} className="auth-sheet" aria-labelledby="auth-title">
        <Link to="/" reloadDocument className="auth-wordmark">
          {APP_NAME}
        </Link>
        <h1 id="auth-title" className="page-title">
          {title}
        </h1>
        {returnTo === null ? null : (
          <p className="auth-switch">Sign in or create an account to accept your invite.</p>
        )}
        {sessionNotice === null || sessionNotice === undefined ? null : (
          <div className="notice-warning" role="status">
            <AlertIcon />
            <p>{sessionNotice}</p>
          </div>
        )}
        <form className="auth-form" noValidate onSubmit={submit}>
          {formError === null ? null : (
            <div className="form-error" role="alert">
              <AlertIcon />
              <p>{formError}</p>
            </div>
          )}
          {fields.map((field) => {
            const error = errors[field.name];
            const hintId = field.hint === undefined ? undefined : `${field.name}-hint`;
            const errorId = error === undefined ? undefined : `${field.name}-error`;
            const ticked = field.tickHint === true && field.check(values[field.name]) === undefined;
            const describedBy = [hintId, errorId].filter((id) => id !== undefined).join(" ");
            return (
              <div className="field" key={field.name}>
                <label className="field-label" htmlFor={field.name}>
                  {field.label}
                </label>
                <div className="auth-control">
                  <input
                    ref={(element) => {
                      if (element === null) inputs.current.delete(field.name);
                      else inputs.current.set(field.name, element);
                    }}
                    id={field.name}
                    name={field.name}
                    className="field-input"
                    type={field.type === "password" && passwordShown ? "text" : field.type}
                    autoComplete={field.autoComplete}
                    value={values[field.name]}
                    aria-invalid={error === undefined ? undefined : true}
                    aria-describedby={describedBy === "" ? undefined : describedBy}
                    onChange={(event) => change(field, event.target.value)}
                    onBlur={() => blur(field)}
                  />
                  {field.type === "password" ? (
                    <button
                      type="button"
                      className="auth-reveal"
                      aria-controls={field.name}
                      onClick={() => setPasswordShown((shown) => !shown)}
                    >
                      {passwordShown ? "Hide" : "Show"}
                      <span className="visually-hidden"> password</span>
                    </button>
                  ) : null}
                </div>
                {hintId === undefined ? null : (
                  <p
                    id={hintId}
                    className={ticked ? "field-hint meta auth-hint-met" : "field-hint meta"}
                  >
                    {ticked ? <CheckIcon small /> : null}
                    {field.hint}
                  </p>
                )}
                {errorId === undefined ? null : (
                  <p id={errorId} className="field-error">
                    <AlertIcon small />
                    <span>{error}</span>
                  </p>
                )}
              </div>
            );
          })}
          <button
            type="submit"
            className="button button-primary auth-submit"
            aria-disabled={submitting || undefined}
          >
            {submitting ? busyLabel : submitLabel}
          </button>
        </form>
        <p className="auth-switch">{footer}</p>
        {/* Someone sent here by an invite or a shared chart has somewhere to go already. */}
        {returnTo === null ? (
          <div className="auth-demo">
            <Link to="/demo" className="button" aria-describedby="auth-demo-note">
              Try the demo
            </Link>
            <p id="auth-demo-note" className="meta">
              Opens a sample workspace. No account needed.
            </p>
          </div>
        ) : null}
      </section>
      <LiveStage
        headline={headline}
        line={line}
        name={"displayName" in values ? String(values.displayName) : ""}
        keys={keys}
        busy={submitting}
        refusals={refusals}
        coverRef={cover}
      />
    </main>
  );
}

const signInFields = [
  {
    name: "email",
    label: "Email",
    type: "email",
    autoComplete: "username",
    check: checkEmail,
  },
  {
    name: "password",
    label: "Password",
    type: "password",
    autoComplete: "current-password",
    check: checkPassword,
  },
] as const satisfies readonly FieldSpec<string>[];

const registerFields = [
  {
    name: "email",
    label: "Email",
    type: "email",
    autoComplete: "username",
    check: checkEmail,
  },
  {
    name: "displayName",
    label: "Display name",
    type: "text",
    autoComplete: "name",
    hint: "Shown to people in your workspaces. 3 to 80 characters.",
    check: checkDisplayName,
  },
  {
    name: "password",
    label: "Password",
    type: "password",
    autoComplete: "new-password",
    hint: "At least 8 characters.",
    tickHint: true,
    check: checkPassword,
  },
] as const satisfies readonly FieldSpec<string>[];

export function SignInPage() {
  const next = useInviteReturnPath();
  return (
    <AuthForm
      title="Sign in"
      headline="Get back in there."
      line="Move across the bars to redraw them."
      fields={signInFields}
      submitLabel="Sign in"
      busyLabel="Signing in…"
      endpoint="/api/auth/login"
      footer={
        <>
          New to {APP_NAME}? <Link to={withNext("/register", next)}>Create an account</Link>
        </>
      }
    />
  );
}

export function RegisterPage() {
  const next = useInviteReturnPath();
  return (
    <AuthForm
      title="Create your account"
      headline="Put your name on it."
      line="Type your display name and watch the yellow cursor."
      fields={registerFields}
      submitLabel="Create account"
      busyLabel="Creating account…"
      endpoint="/api/auth/register"
      footer={
        <>
          Already have an account? <Link to={withNext("/signin", next)}>Sign in</Link>
        </>
      }
    />
  );
}
