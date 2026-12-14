import {
  WORKSPACE_ROLES,
  memberListResponseSchema,
  type Member,
  type WorkspaceRole,
} from "@livecolab/shared";
import { useEffect, useState } from "react";
import { useAuth } from "../auth/AuthContext";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { FailedState, FeedbackLine, LoadingSkeleton, type Feedback } from "../components/states";
import { ROLE_LABELS } from "../invites/api";
import { deleteJson, getJson, patchJson, serverMessage } from "../lib/api";

const GENERIC_ERROR = "Something went wrong. Try again.";
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

type ListState = { kind: "loading" } | { kind: "loaded"; members: Member[] } | { kind: "failed" };

/**
 * Settings → Members (AUTH-03, AUTH-04): every member sees who is in the workspace and their
 * role; admins also change roles and remove members, each with feedback, and removal asks for
 * confirmation first. Changes reach the member's open charts at once (the server's cut-off).
 */
export function MembersPanel({
  workspaceId,
  canManage,
  onOwnAccessChanged,
}: {
  workspaceId: string;
  canManage: boolean;
  /** Called after the caller changed their own role or left: their access to this page changed. */
  onOwnAccessChanged: () => void;
}) {
  const { user, setUser } = useAuth();
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const membersUrl = `/api/workspaces/${encodeURIComponent(workspaceId)}/members`;
  const myId = user?.id;

  useEffect(() => {
    let active = true;
    getJson(membersUrl).then(
      ({ status, body }) => {
        if (!active) return;
        if (status === 401) {
          setUser(null);
          return;
        }
        const parsed = status === 200 ? memberListResponseSchema.safeParse(body).data : undefined;
        setList(
          parsed === undefined ? { kind: "failed" } : { kind: "loaded", members: parsed.members },
        );
      },
      () => {
        if (active) setList({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [membersUrl, attempt, setUser]);

  const reload = () => setAttempt((n) => n + 1);
  const nameOf = (member: Member) => (member.userId === myId ? "you" : member.displayName);

  async function changeRole(member: Member, role: WorkspaceRole) {
    setBusy(member.userId);
    setFeedback(null);
    try {
      const { status, body } = await patchJson(`${membersUrl}/${member.userId}`, { role });
      if (status === 401) setUser(null);
      else if (status === 200) {
        setFeedback({
          kind: "saved",
          text:
            member.userId === myId
              ? `You are now ${ROLE_LABELS[role].toLowerCase()}.`
              : `${member.displayName} is now ${ROLE_LABELS[role].toLowerCase()}.`,
        });
        if (member.userId === myId) onOwnAccessChanged();
      } else setFeedback({ kind: "error", text: serverMessage(body, GENERIC_ERROR) });
    } catch {
      setFeedback({ kind: "error", text: NETWORK_ERROR });
    } finally {
      setBusy(null);
      // Shows the stored roles, which also puts back a select after a refused change.
      reload();
    }
  }

  async function remove(member: Member) {
    setRemoving(null);
    setBusy(member.userId);
    setFeedback(null);
    try {
      const { status, body } = await deleteJson(`${membersUrl}/${member.userId}`);
      if (status === 401) setUser(null);
      else if (status === 204) {
        if (member.userId === myId) {
          onOwnAccessChanged();
          return;
        }
        setFeedback({ kind: "saved", text: `${member.displayName} was removed.` });
      } else setFeedback({ kind: "error", text: serverMessage(body, GENERIC_ERROR) });
    } catch {
      setFeedback({ kind: "error", text: NETWORK_ERROR });
    } finally {
      setBusy(null);
      reload();
    }
  }

  return (
    <section className="members-panel" aria-labelledby="members-title">
      <h2 id="members-title" className="panel-title">
        Members
      </h2>
      <p className="meta">
        {canManage
          ? "Change a role or remove someone. Changes reach their open charts right away."
          : "Only admins can change roles or remove members."}
      </p>
      <FeedbackLine feedback={feedback} />
      {list.kind === "loading" ? (
        <LoadingSkeleton shape="table" label="Loading members" />
      ) : list.kind === "failed" ? (
        <FailedState title="Could not load members" headingLevel={3} onRetry={reload}>
          Check your connection and try again.
        </FailedState>
      ) : (
        <div className="invites-table-wrap">
          <table className="invites-table members-table">
            <caption className="visually-hidden">Members</caption>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Email</th>
                <th scope="col">Role</th>
                <th scope="col">Joined</th>
                {canManage ? (
                  <th scope="col">
                    <span className="visually-hidden">Actions</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {list.members.map((member) => (
                <tr key={member.userId}>
                  <td>
                    {member.displayName}
                    {member.userId === myId ? <span className="meta"> (you)</span> : null}
                  </td>
                  <td>{member.email}</td>
                  <td>
                    {canManage ? (
                      <select
                        className="field-input members-role"
                        aria-label={`Role for ${nameOf(member)}`}
                        value={member.role}
                        disabled={busy === member.userId}
                        onChange={(event) =>
                          void changeRole(member, event.target.value as WorkspaceRole)
                        }
                      >
                        {WORKSPACE_ROLES.map((role) => (
                          <option key={role} value={role}>
                            {ROLE_LABELS[role]}
                          </option>
                        ))}
                      </select>
                    ) : (
                      ROLE_LABELS[member.role]
                    )}
                  </td>
                  <td className="tabular-nums">{dateFormat.format(new Date(member.joinedAt))}</td>
                  {canManage ? (
                    <td>
                      <button
                        type="button"
                        className="button"
                        aria-label={
                          member.userId === myId
                            ? "Leave this workspace"
                            : `Remove ${member.displayName}`
                        }
                        disabled={busy === member.userId}
                        onClick={() => setRemoving(member)}
                      >
                        {member.userId === myId ? "Leave" : "Remove"}
                      </button>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ConfirmDialog
        open={removing !== null}
        title={
          removing?.userId === myId
            ? "Leave this workspace?"
            : `Remove ${removing?.displayName ?? ""}?`
        }
        confirmLabel={removing?.userId === myId ? "Leave workspace" : "Remove member"}
        onConfirm={() => {
          if (removing !== null) void remove(removing);
        }}
        onCancel={() => setRemoving(null)}
      >
        {removing?.userId === myId
          ? "You lose access to this workspace and its charts. An admin can invite you again."
          : "They lose access to this workspace and its charts at once, along with any chart access given to them. You can invite them again later."}
      </ConfirmDialog>
    </section>
  );
}
