import {
  chartAccessResponseSchema,
  type ChartAccessResponse,
  type Member,
} from "@livecolab/shared";
import { useId, useState } from "react";
import { useAuth } from "../auth/AuthContext";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AlertIcon, LockIcon } from "../components/icons";
import type { Feedback } from "../components/states";
import { ROLE_LABELS } from "../invites/api";
import { putJson, serverMessage } from "../lib/api";
import { NETWORK_ERROR } from "./messages";

export type Access = ChartAccessResponse["access"];
type Level = "role" | "view" | "edit";

const GENERIC_ERROR = "Couldn’t save the access change. Try again.";

/** What a non-admin's access select says when they have no override. */
function fromRole(member: Member): string {
  return `From role (${member.role === "editor" ? "can edit" : "can view"})`;
}

/**
 * Restrict the chart and give members their own view or edit access, above or below their role
 * (AUTH-05). Each change saves at once through `PUT /api/charts/:id/access` with feedback; open
 * copies of the chart react right away. Restricting asks first, and says that the chart's dataset
 * stays visible to every member (D9) and that its public links still work (D61).
 */
export function PeoplePanel({
  chartId,
  access,
  members,
  warning,
  onSaved,
  onFeedback,
}: {
  chartId: string;
  access: Access;
  members: Member[];
  /** Says that public links and embeds outlive the restriction, when there are any. */
  warning: string | null;
  onSaved: (access: Access) => void;
  onFeedback: (feedback: Feedback) => void;
}) {
  const { setUser } = useAuth();
  const restrictId = useId();
  const [saving, setSaving] = useState(false);
  const [confirmRestrict, setConfirmRestrict] = useState(false);

  async function save(restricted: boolean, overrides: Access["overrides"]) {
    setSaving(true);
    onFeedback(null);
    try {
      const { status, body } = await putJson(`/api/charts/${encodeURIComponent(chartId)}/access`, {
        restricted,
        overrides: overrides.map(({ userId, level }) => ({ userId, level })),
      });
      const saved = status === 200 ? chartAccessResponseSchema.safeParse(body).data : undefined;
      if (status === 401) setUser(null);
      else if (saved !== undefined) {
        onSaved(saved.access);
        onFeedback({ kind: "saved", text: "Access saved." });
      } else onFeedback({ kind: "error", text: serverMessage(body, GENERIC_ERROR) });
    } catch {
      onFeedback({ kind: "error", text: NETWORK_ERROR });
    } finally {
      setSaving(false);
    }
  }

  function setLevel(member: Member, level: Level) {
    const others = access.overrides.filter((item) => item.userId !== member.userId);
    const overrides =
      level === "role"
        ? others
        : [...others, { userId: member.userId, displayName: member.displayName, level }];
    void save(access.restricted, overrides);
  }

  const levelOf = (userId: string): Level =>
    access.overrides.find((item) => item.userId === userId)?.level ?? "role";

  return (
    <div className="share-panel">
      <div className="access-restrict">
        <input
          id={restrictId}
          type="checkbox"
          checked={access.restricted}
          disabled={saving}
          aria-describedby={`${restrictId}-hint`}
          onChange={(event) => {
            if (event.target.checked) setConfirmRestrict(true);
            else void save(false, access.overrides);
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
      {access.restricted && warning !== null ? (
        <div className="notice-warning">
          <AlertIcon />
          <p>{warning}</p>
        </div>
      ) : null}
      <div className="invites-table-wrap">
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
                      onChange={(event) => setLevel(member, event.target.value as Level)}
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
      </div>
      <ConfirmDialog
        open={confirmRestrict}
        title="Restrict this chart?"
        confirmLabel="Restrict chart"
        onConfirm={() => {
          setConfirmRestrict(false);
          void save(true, access.overrides);
        }}
        onCancel={() => setConfirmRestrict(false)}
      >
        <p>
          Members without access won’t see this chart, its settings, comments, or history, and
          anyone who has it open loses it right away. Its dataset, {access.dataset.name}, stays
          visible to every workspace member on the Datasets screen. Keep source rows that must stay
          private in a separate workspace.
        </p>
        {warning === null ? null : <p>{warning}</p>}
      </ConfirmDialog>
    </div>
  );
}
