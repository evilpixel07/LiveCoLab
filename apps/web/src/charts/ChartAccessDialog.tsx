import {
  chartAccessResponseSchema,
  memberListResponseSchema,
  type ChartAccessResponse,
  type Member,
} from "@livecolab/shared";
import { useEffect, useId, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import { useAuth } from "../auth/AuthContext";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { CloseIcon, LockIcon } from "../components/icons";
import { FailedState, FeedbackLine, LoadingSkeleton, type Feedback } from "../components/states";
import { ROLE_LABELS } from "../invites/api";
import { getJson, putJson, serverMessage } from "../lib/api";

type Access = ChartAccessResponse["access"];
type Level = "role" | "view" | "edit";

const GENERIC_ERROR = "Couldn’t save the access change. Try again.";
const NETWORK_ERROR = "Could not reach the server. Check your connection and try again.";

type LoadState =
  { kind: "loading" } | { kind: "loaded"; access: Access; members: Member[] } | { kind: "failed" };

/** What a non-admin's access select says when they have no override. */
function fromRole(member: Member): string {
  return `From role (${member.role === "editor" ? "can edit" : "can view"})`;
}

/**
 * The chart access panel (AUTH-05), for admins: restrict the chart and give members their own
 * view or edit access, above or below their role. Each change saves at once through
 * `PUT /api/charts/:id/access` with feedback; open copies of the chart react right away.
 * Restricting asks first, and says the chart's dataset stays visible to every member (D9).
 */
export function ChartAccessDialog({
  chartId,
  workspaceId,
  open,
  onClose,
}: {
  chartId: string;
  workspaceId: string;
  open: boolean;
  onClose: () => void;
}) {
  const { setUser } = useAuth();
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const restrictId = useId();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [confirmRestrict, setConfirmRestrict] = useState(false);
  const accessUrl = `/api/charts/${encodeURIComponent(chartId)}/access`;

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setState({ kind: "loading" });
    Promise.all([
      getJson(accessUrl),
      getJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/members`),
    ]).then(
      ([accessResponse, membersResponse]) => {
        if (!active) return;
        if (accessResponse.status === 401 || membersResponse.status === 401) {
          setUser(null);
          return;
        }
        const access = chartAccessResponseSchema.safeParse(accessResponse.body).data?.access;
        const members = memberListResponseSchema.safeParse(membersResponse.body).data?.members;
        setState(
          access === undefined || members === undefined
            ? { kind: "failed" }
            : { kind: "loaded", access, members },
        );
      },
      () => {
        if (active) setState({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [open, accessUrl, workspaceId, attempt, setUser]);

  function handleClose(event: SyntheticEvent<HTMLDialogElement>) {
    // React passes a nested dialog's close up to this one; only this dialog's own counts.
    if (event.target !== event.currentTarget) return;
    if (opener.current?.isConnected === true) opener.current.focus();
    opener.current = null;
    setFeedback(null);
    if (open) onClose();
  }

  async function save(access: Access, restricted: boolean, overrides: Access["overrides"]) {
    setSaving(true);
    setFeedback(null);
    try {
      const { status, body } = await putJson(accessUrl, {
        restricted,
        overrides: overrides.map(({ userId, level }) => ({ userId, level })),
      });
      const saved = status === 200 ? chartAccessResponseSchema.safeParse(body).data : undefined;
      if (status === 401) setUser(null);
      else if (saved !== undefined) {
        setState((current) =>
          current.kind === "loaded" ? { ...current, access: saved.access } : current,
        );
        setFeedback({ kind: "saved", text: "Access saved." });
      } else {
        setFeedback({ kind: "error", text: serverMessage(body, GENERIC_ERROR) });
        setState((current) => (current.kind === "loaded" ? { ...current, access } : current));
      }
    } catch {
      setFeedback({ kind: "error", text: NETWORK_ERROR });
    } finally {
      setSaving(false);
    }
  }

  function setLevel(access: Access, member: Member, level: Level) {
    const others = access.overrides.filter((item) => item.userId !== member.userId);
    const overrides =
      level === "role"
        ? others
        : [...others, { userId: member.userId, displayName: member.displayName, level }];
    void save(access, access.restricted, overrides);
  }

  let body;
  if (state.kind === "loading") {
    body = <LoadingSkeleton shape="table" label="Loading chart access" />;
  } else if (state.kind === "failed") {
    body = (
      <FailedState
        title="Could not load chart access"
        headingLevel={3}
        onRetry={() => setAttempt((n) => n + 1)}
      >
        Check your connection and try again.
      </FailedState>
    );
  } else {
    const { access, members } = state;
    const levelOf = (userId: string): Level =>
      access.overrides.find((item) => item.userId === userId)?.level ?? "role";
    body = (
      <>
        <div className="access-restrict">
          <input
            id={restrictId}
            type="checkbox"
            checked={access.restricted}
            disabled={saving}
            aria-describedby={`${restrictId}-hint`}
            onChange={(event) => {
              if (event.target.checked) setConfirmRestrict(true);
              else void save(access, false, access.overrides);
            }}
          />
          <div>
            <label htmlFor={restrictId} className="field-label">
              Restrict this chart
            </label>
            <p id={`${restrictId}-hint`} className="meta">
              {access.restricted ? (
                <>
                  <LockIcon small /> Only admins and the members given access below can see this
                  chart. Its dataset, {access.dataset.name}, stays visible to every member.
                </>
              ) : (
                "Every member can see this chart, and editors can change it."
              )}
            </p>
          </div>
        </div>
        <table className="invites-table access-table">
          <caption className="visually-hidden">Access for each member</caption>
          <thead>
            <tr>
              <th scope="col">Member</th>
              <th scope="col">Workspace role</th>
              <th scope="col">Access to this chart</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.userId}>
                <td>{member.displayName}</td>
                <td>{ROLE_LABELS[member.role]}</td>
                <td>
                  {member.role === "admin" ? (
                    <span className="meta">Full access (admin)</span>
                  ) : (
                    <select
                      className="field-input"
                      aria-label={`Access for ${member.displayName}`}
                      value={levelOf(member.userId)}
                      disabled={saving}
                      onChange={(event) => setLevel(access, member, event.target.value as Level)}
                    >
                      <option value="role">
                        {access.restricted ? "No access" : fromRole(member)}
                      </option>
                      <option value="view">Can view</option>
                      <option value="edit">Can edit</option>
                    </select>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <ConfirmDialog
          open={confirmRestrict}
          title="Restrict this chart?"
          confirmLabel="Restrict chart"
          onConfirm={() => {
            setConfirmRestrict(false);
            void save(access, true, access.overrides);
          }}
          onCancel={() => setConfirmRestrict(false)}
        >
          Members without access won’t see this chart, its settings, comments, or history, and
          anyone who has it open loses it right away. Its dataset, {access.dataset.name}, stays
          visible to every workspace member on the Datasets screen. Keep source rows that must stay
          private in a separate workspace.
        </ConfirmDialog>
      </>
    );
  }

  return (
    <dialog
      ref={ref}
      className="confirm-dialog access-dialog"
      aria-labelledby={titleId}
      onClose={handleClose}
    >
      <div className="access-dialog-header">
        <h2 id={titleId} className="panel-title">
          Chart access
        </h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
      <FeedbackLine feedback={feedback} />
      {body}
    </dialog>
  );
}
