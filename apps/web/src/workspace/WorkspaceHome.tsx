import { workspaceNameSchema } from "@livecolab/shared";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Navigate, useNavigate } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { LiveLayout } from "../auth/LiveLayout";
import { AlertIcon } from "../components/icons";
import { FailedState, LoadingSkeleton } from "../components/states";
import { getJson, postJson } from "../lib/api";
import { parseWorkspace, parseWorkspaces, workspacePath } from "./api";
import type { Workspace } from "./api";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";

/** Uses the server's name rule, so mistakes show inline before a request. */
export function checkWorkspaceName(value: string): string | undefined {
  const result = workspaceNameSchema.safeParse(value);
  return result.success ? undefined : result.error.issues[0]?.message;
}

function serverNameError(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !("fields" in body)) return undefined;
  const fields = body.fields as Record<string, unknown> | null;
  const message = fields?.name ?? fields?._;
  return typeof message === "string" ? message : undefined;
}

/** The create-workspace screen: one form in front of the live wall, like sign-in. */
function CreateWorkspacePage() {
  const navigate = useNavigate();
  const { user, setUser } = useAuth();
  const [keys, setKeys] = useState(0);
  const [refusals, setRefusals] = useState(0);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  function showError(message: string) {
    setRefusals((count) => count + 1);
    setError(message);
    input.current?.focus();
  }

  function refuse(message: string) {
    setRefusals((count) => count + 1);
    setFormError(message);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setFormError(null);
    const checked = checkWorkspaceName(name);
    if (checked !== undefined) {
      showError(checked);
      return;
    }
    setError(undefined);
    setSubmitting(true);
    try {
      const { status, body } = await postJson("/api/workspaces", { name });
      const workspace = status === 201 ? parseWorkspace(body) : null;
      if (workspace !== null) {
        navigate(workspacePath(workspace.id), { replace: true });
        return;
      }
      if (status === 401) {
        setUser(null);
        return;
      }
      const fromServer = serverNameError(body);
      if (fromServer !== undefined) showError(fromServer);
      else refuse(GENERIC_ERROR);
    } catch {
      refuse(NETWORK_ERROR);
    } finally {
      setSubmitting(false);
    }
  }

  const errorId = error === undefined ? undefined : "name-error";
  return (
    <LiveLayout
      labelledBy="create-workspace-title"
      headline="Give it a name."
      line="Every letter you type paints a bar."
      name={user?.displayName}
      keys={keys}
      busy={submitting}
      refusals={refusals}
      account
    >
      <h1 id="create-workspace-title" className="page-title">
        Create your workspace
      </h1>
      <p className="auth-switch">Charts, datasets, and members live in a workspace.</p>
      <form className="auth-form" noValidate onSubmit={submit}>
        {formError === null ? null : (
          <div className="form-error" role="alert">
            <AlertIcon />
            <p>{formError}</p>
          </div>
        )}
        <div className="field">
          <label className="field-label" htmlFor="name">
            Workspace name
          </label>
          <input
            ref={input}
            id="name"
            name="name"
            className="field-input"
            type="text"
            autoComplete="off"
            value={name}
            aria-invalid={error === undefined ? undefined : true}
            aria-describedby={["name-hint", errorId].filter(Boolean).join(" ")}
            onChange={(event) => {
              setName(event.target.value);
              setKeys((count) => count + 1);
              if (error !== undefined) setError(checkWorkspaceName(event.target.value));
            }}
            onBlur={() => {
              if (name !== "") setError(checkWorkspaceName(name));
            }}
          />
          <p id="name-hint" className="field-hint meta">
            Shown to everyone in the workspace. Up to 80 characters.
          </p>
          {errorId === undefined ? null : (
            <p id={errorId} className="field-error">
              <AlertIcon small />
              <span>{error}</span>
            </p>
          )}
        </div>
        <button
          type="submit"
          className="button button-primary auth-submit"
          aria-disabled={submitting || undefined}
        >
          {submitting ? "Creating workspace…" : "Create workspace"}
        </button>
      </form>
    </LiveLayout>
  );
}

type ListState =
  { kind: "loading" } | { kind: "loaded"; workspaces: Workspace[] } | { kind: "failed" };

/**
 * Where sign-in and registration land: opens the user's first workspace (oldest membership),
 * or shows the create-workspace screen when they have none.
 */
export function WorkspaceHome() {
  const { setUser } = useAuth();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    getJson("/api/workspaces").then(
      ({ status, body }) => {
        if (!active) return;
        if (status === 401) {
          setUser(null);
          return;
        }
        const workspaces = status === 200 ? parseWorkspaces(body) : null;
        setState(workspaces === null ? { kind: "failed" } : { kind: "loaded", workspaces });
      },
      () => {
        if (active) setState({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [attempt, setUser]);

  if (state.kind === "loading") {
    return (
      <main className="auth-loading">
        <LoadingSkeleton shape="chart" label="Loading your workspaces" />
      </main>
    );
  }
  if (state.kind === "failed") {
    return (
      <main className="auth-loading">
        <FailedState
          title="Could not load your workspaces"
          onRetry={() => {
            setState({ kind: "loading" });
            setAttempt((current) => current + 1);
          }}
        >
          Check your connection and try again.
        </FailedState>
      </main>
    );
  }
  const [first] = state.workspaces;
  if (first !== undefined) {
    return <Navigate to={workspacePath(first.id)} replace />;
  }
  return <CreateWorkspacePage />;
}
