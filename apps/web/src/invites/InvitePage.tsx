import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { LiveLayout } from "../auth/LiveLayout";
import { AlertIcon } from "../components/icons";
import { EmptyState, FailedState, LoadingSkeleton } from "../components/states";
import { getJson, postJson } from "../lib/api";
import { workspacePath } from "../workspace/api";
import {
  ROLE_LABELS,
  invitePath,
  parseAcceptedWorkspaceId,
  parseInvitePreview,
  withNext,
} from "./api";
import type { InvitePreview } from "./api";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";
const RATE_LIMITED = "Too many invite requests. Wait a minute and try again.";

type LoadState =
  | { kind: "loading" }
  | { kind: "loaded"; invite: InvitePreview }
  | { kind: "invalid" }
  | { kind: "rate-limited" }
  | { kind: "failed" };

function InviteLayout({
  headline,
  line,
  busy,
  refusals,
  children,
}: {
  headline: string;
  line: string;
  busy?: boolean;
  refusals?: number;
  children: ReactNode;
}) {
  const { user } = useAuth();
  return (
    <LiveLayout
      labelledBy="invite-title"
      headline={headline}
      line={line}
      name={user?.displayName}
      busy={busy}
      refusals={refusals}
      account
    >
      {children}
    </LiveLayout>
  );
}

function InviteInvalid() {
  return (
    <InviteLayout headline="That link is done." line="Whoever sent it can make you a new one.">
      <h1 id="invite-title" className="page-title">
        This invite is no longer valid
      </h1>
      <EmptyState
        title="Ask for a new invite link"
        action={<Link to="/w">Go to your workspaces</Link>}
      >
        The link has expired, was already used, or was revoked by a workspace admin.
      </EmptyState>
    </InviteLayout>
  );
}

/** Shows the workspace and role an invite grants, and joins the workspace on request. */
function InviteDetails({
  token,
  invite,
  onInvalid,
}: {
  token: string;
  invite: InvitePreview;
  onInvalid: () => void;
}) {
  const navigate = useNavigate();
  const { setUser } = useAuth();
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refusals, setRefusals] = useState(0);

  function refuse(message: string) {
    setRefusals((count) => count + 1);
    setError(message);
  }

  async function join() {
    if (joining) return;
    setJoining(true);
    setError(null);
    try {
      const { status, body } = await postJson(`/api/invites/${encodeURIComponent(token)}/accept`);
      const workspaceId = status === 200 || status === 201 ? parseAcceptedWorkspaceId(body) : null;
      if (workspaceId !== null) {
        navigate(workspacePath(workspaceId), { replace: true });
        return;
      }
      if (status === 401) setUser(null);
      else if (status === 404) onInvalid();
      else refuse(status === 429 ? RATE_LIMITED : GENERIC_ERROR);
    } catch {
      refuse(NETWORK_ERROR);
    } finally {
      setJoining(false);
    }
  }

  const role = ROLE_LABELS[invite.role];
  return (
    <InviteLayout
      headline={invite.memberRole === null ? "Your spot is ready." : "You’re already in."}
      line="That yellow cursor is you."
      busy={joining}
      refusals={refusals}
    >
      <h1 id="invite-title" className="page-title">
        Join {invite.workspaceName}
      </h1>
      {invite.memberRole === null ? (
        <>
          <p>
            You’re invited to join this workspace as <strong>{role}</strong>.
          </p>
          {error === null ? null : (
            <div className="form-error" role="alert">
              <AlertIcon />
              <p>{error}</p>
            </div>
          )}
          <button
            type="button"
            className="button button-primary auth-submit"
            aria-disabled={joining || undefined}
            onClick={join}
          >
            {joining ? "Joining workspace…" : "Join workspace"}
          </button>
        </>
      ) : (
        <>
          <p>
            You’re already a member of this workspace as{" "}
            <strong>{ROLE_LABELS[invite.memberRole]}</strong>. The invite is for {role} and doesn’t
            change your role.
          </p>
          <Link
            className="button button-primary auth-submit"
            to={workspacePath(invite.workspaceId)}
          >
            Open workspace
          </Link>
        </>
      )}
    </InviteLayout>
  );
}

function SignedInInvitePage({ token }: { token: string }) {
  const { setUser } = useAuth();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    getJson(`/api/invites/${encodeURIComponent(token)}`).then(
      ({ status, body }) => {
        if (!active) return;
        if (status === 401) {
          setUser(null);
          return;
        }
        if (status === 404) {
          setState({ kind: "invalid" });
          return;
        }
        if (status === 429) {
          setState({ kind: "rate-limited" });
          return;
        }
        const invite = status === 200 ? parseInvitePreview(body) : null;
        setState(invite === null ? { kind: "failed" } : { kind: "loaded", invite });
      },
      () => {
        if (active) setState({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [token, attempt, setUser]);

  if (state.kind === "loading") {
    return (
      <main className="auth-loading">
        <LoadingSkeleton shape="chart" label="Loading the invite" />
      </main>
    );
  }
  if (state.kind === "invalid") return <InviteInvalid />;
  if (state.kind === "loaded") {
    return (
      <InviteDetails
        token={token}
        invite={state.invite}
        onInvalid={() => setState({ kind: "invalid" })}
      />
    );
  }
  return (
    <main className="auth-loading">
      <FailedState
        title="Could not load this invite"
        onRetry={() => {
          setState({ kind: "loading" });
          setAttempt((n) => n + 1);
        }}
      >
        {state.kind === "rate-limited" ? RATE_LIMITED : "Check your connection and try again."}
      </FailedState>
    </main>
  );
}

/**
 * The page an invite link opens. Signed-out visitors go to sign-in and come back here after
 * signing in or registering (PRD decisions).
 */
export function InvitePage() {
  const { user } = useAuth();
  const token = useParams().token ?? "";
  if (user === undefined) {
    return (
      <main className="auth-loading">
        <LoadingSkeleton shape="chart" label="Checking your session" />
      </main>
    );
  }
  if (user === null) {
    return <Navigate to={withNext("/signin", invitePath(token))} replace />;
  }
  return <SignedInInvitePage token={token} />;
}
