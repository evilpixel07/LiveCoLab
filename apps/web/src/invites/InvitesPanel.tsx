import { WORKSPACE_ROLES, type WorkspaceRole } from "@livecolab/shared";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { useAuth } from "../auth/AuthContext";
import { AlertIcon } from "../components/icons";
import { FailedState, LoadingSkeleton } from "../components/states";
import { deleteJson, getJson, postJson, serverMessage } from "../lib/api";
import { ROLE_LABELS, parseCreatedInvite, parseInvites } from "./api";
import type { InviteSummary } from "./api";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";

const STATUS_LABELS: Record<InviteSummary["status"], string> = {
  active: "Active",
  used: "Used",
  revoked: "Revoked",
  expired: "Expired",
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type ListState =
  { kind: "loading" } | { kind: "loaded"; invites: InviteSummary[] } | { kind: "failed" };

/**
 * Invite management for admins, under Members in Settings: create a link with a role, copy it
 * (it is shown once), and revoke links.
 */
export function InvitesPanel({ workspaceId }: { workspaceId: string }) {
  const { setUser } = useAuth();
  const [role, setRole] = useState<WorkspaceRole>("editor");
  const [creating, setCreating] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const invitesUrl = `/api/workspaces/${encodeURIComponent(workspaceId)}/invites`;

  useEffect(() => {
    let active = true;
    getJson(invitesUrl).then(
      ({ status, body }) => {
        if (!active) return;
        if (status === 401) {
          setUser(null);
          return;
        }
        const invites = status === 200 ? parseInvites(body) : null;
        setList(invites === null ? { kind: "failed" } : { kind: "loaded", invites });
      },
      () => {
        if (active) setList({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [invitesUrl, attempt, setUser]);

  function reload() {
    setAttempt((n) => n + 1);
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    setError(null);
    setCopyStatus(null);
    try {
      const { status, body } = await postJson(invitesUrl, { role });
      const created = status === 201 ? parseCreatedInvite(body) : null;
      if (created !== null) {
        setLink(created.link);
        reload();
      } else if (status === 401) {
        setUser(null);
      } else {
        // Says why when a limit was reached (too many active links, or too many too quickly).
        setError(serverMessage(body, GENERIC_ERROR));
      }
    } catch {
      setError(NETWORK_ERROR);
    } finally {
      setCreating(false);
    }
  }

  async function copy() {
    if (link === null) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopyStatus("Link copied.");
    } catch {
      setCopyStatus("Could not copy. Select the link and copy it.");
    }
  }

  async function revoke(id: string) {
    setError(null);
    try {
      const { status } = await deleteJson(`/api/invites/${encodeURIComponent(id)}`);
      if (status === 401) setUser(null);
      else if (status === 204) reload();
      else setError(GENERIC_ERROR);
    } catch {
      setError(NETWORK_ERROR);
    }
  }

  return (
    <section className="invites-panel" aria-labelledby="invites-title">
      <h2 id="invites-title" className="panel-title">
        Invite links
      </h2>
      <p className="meta">
        A link adds one person to this workspace with its role. It works once and expires after 7
        days.
      </p>
      <form className="invites-create" noValidate onSubmit={create}>
        <div className="field">
          <label className="field-label" htmlFor="invite-role">
            Role
          </label>
          <select
            id="invite-role"
            className="field-input"
            value={role}
            onChange={(event) => setRole(event.target.value as WorkspaceRole)}
          >
            {WORKSPACE_ROLES.map((value) => (
              <option key={value} value={value}>
                {ROLE_LABELS[value]}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          className="button button-primary"
          aria-disabled={creating || undefined}
        >
          {creating ? "Creating link…" : "Create invite link"}
        </button>
      </form>
      {error === null ? null : (
        <div className="form-error" role="alert">
          <AlertIcon />
          <p>{error}</p>
        </div>
      )}
      {link === null ? null : (
        <div className="field">
          <label className="field-label" htmlFor="invite-link">
            Invite link
          </label>
          <div className="invites-link-row">
            <input
              id="invite-link"
              className="field-input"
              type="text"
              readOnly
              value={link}
              aria-describedby="invite-link-hint"
              onFocus={(event) => event.target.select()}
            />
            <button type="button" className="button" onClick={copy}>
              Copy link
            </button>
          </div>
          <p id="invite-link-hint" className="field-hint meta">
            Copy this link now. It isn’t shown again.
          </p>
          <p className="meta" role="status">
            {copyStatus}
          </p>
        </div>
      )}
      {list.kind === "loading" ? (
        <LoadingSkeleton shape="table" label="Loading invite links" />
      ) : list.kind === "failed" ? (
        <FailedState title="Could not load invite links" headingLevel={3} onRetry={reload}>
          Check your connection and try again.
        </FailedState>
      ) : list.invites.length === 0 ? (
        <p className="meta">No invite links yet.</p>
      ) : (
        <div className="invites-table-wrap">
          <table className="invites-table">
            <caption className="visually-hidden">Invite links</caption>
            <thead>
              <tr>
                <th scope="col">Role</th>
                <th scope="col">Status</th>
                <th scope="col">Expires</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.invites.map((invite) => (
                <tr key={invite.id}>
                  <td>{ROLE_LABELS[invite.role]}</td>
                  <td>{STATUS_LABELS[invite.status]}</td>
                  <td className="tabular-nums">{dateFormat.format(new Date(invite.expiresAt))}</td>
                  <td>
                    {invite.status === "active" ? (
                      <button
                        type="button"
                        className="button"
                        aria-label={`Revoke ${ROLE_LABELS[invite.role]} invite created ${dateFormat.format(new Date(invite.createdAt))}`}
                        onClick={() => void revoke(invite.id)}
                      >
                        Revoke
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
