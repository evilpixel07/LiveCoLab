import {
  ANY_ORIGIN,
  SHARE_LINK_EXPIRY_DAYS,
  SHARE_LINK_NAME_MAX_LENGTH,
  shareLinkCreatedResponseSchema,
  shareLinkResponseSchema,
  type ShareLinkSummary,
} from "@livecolab/shared";
import { useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useAuth } from "../auth/AuthContext";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { AlertIcon } from "../components/icons";
import type { Feedback } from "../components/states";
import { parseFieldErrors } from "../datasets/api";
import { deleteJson, patchJson, postJson, serverMessage } from "../lib/api";
import { audienceText, dateText, endText, parseSites, sitesText } from "./manage";
import { NETWORK_ERROR } from "./messages";

type Created = ReturnType<typeof shareLinkCreatedResponseSchema.parse>;
type Audience = ShareLinkSummary["audience"];

/** An embed's sites as the form holds them. */
interface Sites {
  any: boolean;
  text: string;
}

const GENERIC_ERROR = "Something went wrong. Try again.";

const TEXT = {
  link: {
    intro: "A link opens a view-only page with the live chart, without comments or history.",
    create: "Create link",
    active: "Active links",
    none: "No active links.",
    noun: "link",
  },
  embed: {
    intro: "An embed shows the live, view-only chart on the sites you list. No sign-in is needed.",
    create: "Create embed",
    active: "Active embeds",
    none: "No active embeds.",
    noun: "embed",
  },
} as const;

const NO_SITES: Sites = { any: false, text: "" };

/** A refusal's reasons: the server's message, or what it says about each field. */
function refusal(body: unknown): string {
  const fields = Object.values(parseFieldErrors(body));
  return fields.length > 0 ? fields.join(" ") : serverMessage(body, GENERIC_ERROR);
}

/**
 * A chart's share links, or its embeds: create one, copy its address or snippet (shown only
 * once), change an embed's sites, and revoke (AC-COL-05-1, AC-COL-06-1). Ended ones are folded
 * away below the active ones.
 */
export function LinksPanel({
  type,
  chartId,
  links,
  onChanged,
  onFeedback,
}: {
  type: "link" | "embed";
  chartId: string;
  /** Those of this type, newest first. */
  links: ShareLinkSummary[];
  /** A link that is new or has changed. */
  onChanged: (link: ShareLinkSummary) => void;
  onFeedback: (feedback: Feedback) => void;
}) {
  const { setUser } = useAuth();
  const id = useId();
  const listTitle = useRef<HTMLHeadingElement>(null);
  const [name, setName] = useState("");
  const [audience, setAudience] = useState<Audience>("members");
  const [expiry, setExpiry] = useState("");
  const [sites, setSites] = useState(NO_SITES);
  const [sitesError, setSitesError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const [editing, setEditing] = useState<{ id: string; sites: Sites } | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ShareLinkSummary | null>(null);
  /** What to do once showing the chart on any site is confirmed. */
  const [anySite, setAnySite] = useState<"create" | "edit" | null>(null);

  const text = TEXT[type];
  const active = links.filter((link) => link.status === "active");
  const ended = links.filter((link) => link.status !== "active");
  const labelOf = (link: ShareLinkSummary) => link.name ?? `Unnamed ${text.noun}`;
  /** Tells unnamed ones apart for screen readers. */
  const spokenLabel = (link: ShareLinkSummary) =>
    link.name ?? `unnamed ${text.noun} created ${dateText(link.createdAt)}`;

  /** Runs one request at a time; `done` gets the answer of any that kept the session. */
  async function send(
    request: () => ReturnType<typeof postJson>,
    done: (status: number, body: unknown) => void,
  ) {
    if (busy) return;
    setBusy(true);
    onFeedback(null);
    try {
      const { status, body } = await request();
      if (status === 401) setUser(null);
      else done(status, body);
    } catch {
      onFeedback({ kind: "error", text: NETWORK_ERROR });
    } finally {
      setBusy(false);
    }
  }

  function create(allowedOrigins?: string[]) {
    void send(
      () =>
        postJson(`/api/charts/${encodeURIComponent(chartId)}/share-links`, {
          type,
          audience: type === "embed" ? "public" : audience,
          name,
          expiresInDays: expiry === "" ? null : Number(expiry),
          ...(allowedOrigins === undefined
            ? {}
            : { allowedOrigins, confirmAnyOrigin: allowedOrigins.includes(ANY_ORIGIN) }),
        }),
      (status, body) => {
        const made =
          status === 201 ? shareLinkCreatedResponseSchema.safeParse(body).data : undefined;
        if (made === undefined) {
          onFeedback({ kind: "error", text: refusal(body) });
          return;
        }
        setCreated(made);
        setName("");
        setAudience("members");
        setExpiry("");
        setSites(NO_SITES);
        onChanged(made.link);
        onFeedback({
          kind: "saved",
          text:
            type === "embed" ? "Embed created. Copy its code now." : "Link created. Copy it now.",
        });
      },
    );
  }

  function saveSites(linkId: string, allowedOrigins: string[]) {
    void send(
      () =>
        patchJson(`/api/share-links/${encodeURIComponent(linkId)}`, {
          allowedOrigins,
          confirmAnyOrigin: allowedOrigins.includes(ANY_ORIGIN),
        }),
      (status, body) => {
        const saved = status === 200 ? shareLinkResponseSchema.safeParse(body).data : undefined;
        if (saved === undefined) {
          onFeedback({ kind: "error", text: refusal(body) });
          return;
        }
        onChanged(saved.link);
        setEditing(null);
        onFeedback({
          kind: "saved",
          text: "Sites saved. They apply the next time a page loads.",
        });
        listTitle.current?.focus();
      },
    );
  }

  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (type === "link") {
      create();
      return;
    }
    setSitesError(null);
    if (sites.any) {
      setAnySite("create");
      return;
    }
    const parsed = parseSites(sites.text);
    if ("error" in parsed) {
      setSitesError(parsed.error);
      document.getElementById(`${id}-new-sites`)?.focus();
    } else create(parsed.sites);
  }

  function handleEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || editing === null) return;
    setEditError(null);
    if (editing.sites.any) {
      setAnySite("edit");
      return;
    }
    const parsed = parseSites(editing.sites.text);
    if ("error" in parsed) {
      setEditError(parsed.error);
      document.getElementById(`${id}-edit-sites`)?.focus();
    } else saveSites(editing.id, parsed.sites);
  }

  function revoke(link: ShareLinkSummary) {
    void send(
      () => deleteJson(`/api/share-links/${encodeURIComponent(link.id)}`),
      (status, body) => {
        if (status !== 204) {
          onFeedback({ kind: "error", text: refusal(body) });
          return;
        }
        onChanged({ ...link, status: "revoked", revokedAt: new Date().toISOString() });
        if (created?.link.id === link.id) setCreated(null);
        if (editing?.id === link.id) setEditing(null);
        onFeedback({
          kind: "saved",
          text: type === "embed" ? "Embed revoked." : "Link revoked.",
        });
        // The row and its button are gone.
        listTitle.current?.focus();
      },
    );
  }

  const describe = (link: ShareLinkSummary) => (
    <div className="share-link-text">
      <p className="share-link-name">{labelOf(link)}</p>
      <p className="meta">
        {type === "embed" ? sitesText(link.allowedOrigins) : audienceText(link)} · {endText(link)}
      </p>
      <p className="meta">
        Created {dateText(link.createdAt)}
        {link.createdBy === null ? "" : ` by ${link.createdBy.name}`}
      </p>
    </div>
  );

  // What was just created, as the list has it now: its sites may have changed since.
  const fresh = links.find((link) => link.id === created?.link.id);

  return (
    <div className="share-panel">
      <p className="meta">{text.intro}</p>
      <form className="share-form" noValidate onSubmit={handleCreate}>
        <div className="share-form-row">
          <div className="field">
            <label className="field-label" htmlFor={`${id}-name`}>
              Name (optional)
            </label>
            <input
              id={`${id}-name`}
              className="field-input"
              type="text"
              maxLength={SHARE_LINK_NAME_MAX_LENGTH}
              autoComplete="off"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label" htmlFor={`${id}-expiry`}>
              Expires
            </label>
            <select
              id={`${id}-expiry`}
              className="field-input"
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
            >
              <option value="">Never</option>
              {SHARE_LINK_EXPIRY_DAYS.map((days) => (
                <option key={days} value={days}>
                  {days === 1 ? "After 1 day" : `After ${days} days`}
                </option>
              ))}
            </select>
          </div>
        </div>
        {type === "link" ? (
          <div className="field">
            <label className="field-label" htmlFor={`${id}-audience`}>
              Who can open it
            </label>
            <select
              id={`${id}-audience`}
              className="field-input"
              value={audience}
              aria-describedby={`${id}-audience-hint`}
              onChange={(event) => setAudience(event.target.value as Audience)}
            >
              <option value="members">Workspace members</option>
              <option value="public">Anyone with the link</option>
            </select>
            <p id={`${id}-audience-hint`} className="field-hint meta">
              {audience === "members"
                ? "Only signed-in members who can already see this chart. It gives nobody new access."
                : "Anyone who gets the link can view this chart without an account."}
            </p>
          </div>
        ) : (
          <SitesField
            id={`${id}-new-sites`}
            sites={sites}
            error={sitesError}
            onChange={(next) => {
              setSites(next);
              setSitesError(null);
            }}
          />
        )}
        <button type="submit" className="button button-primary" aria-disabled={busy || undefined}>
          {text.create}
        </button>
      </form>
      {created === null || fresh === undefined ? null : (
        <CreatedLink key={created.link.id} created={created} link={fresh} onFeedback={onFeedback} />
      )}
      <section className="share-list" aria-labelledby={`${id}-active`}>
        <h3 id={`${id}-active`} ref={listTitle} tabIndex={-1}>
          {text.active}
        </h3>
        {active.length === 0 ? (
          <p className="meta">{text.none}</p>
        ) : (
          <ul>
            {active.map((link) => (
              <li key={link.id}>
                <div className="share-link">
                  {describe(link)}
                  <div className="share-link-actions">
                    {type === "embed" && editing?.id !== link.id ? (
                      <button
                        type="button"
                        className="button"
                        aria-label={`Change sites of ${spokenLabel(link)}`}
                        onClick={() => {
                          const any = link.allowedOrigins.includes(ANY_ORIGIN);
                          setEditError(null);
                          setEditing({
                            id: link.id,
                            sites: { any, text: any ? "" : link.allowedOrigins.join("\n") },
                          });
                        }}
                      >
                        Change sites
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="button"
                      aria-label={`Revoke ${spokenLabel(link)}`}
                      aria-disabled={busy || undefined}
                      onClick={() => {
                        if (!busy) setRevoking(link);
                      }}
                    >
                      Revoke
                    </button>
                  </div>
                </div>
                {editing?.id === link.id ? (
                  <form
                    className="share-form"
                    aria-label={`Sites of ${spokenLabel(link)}`}
                    noValidate
                    onSubmit={handleEdit}
                  >
                    <SitesField
                      id={`${id}-edit-sites`}
                      sites={editing.sites}
                      error={editError}
                      autoFocus
                      onChange={(next) => {
                        setEditing({ id: link.id, sites: next });
                        setEditError(null);
                      }}
                    />
                    <div className="share-link-actions">
                      <button type="submit" className="button" aria-disabled={busy || undefined}>
                        Save sites
                      </button>
                      <button
                        type="button"
                        className="button"
                        onClick={() => {
                          setEditing(null);
                          listTitle.current?.focus();
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
      {ended.length === 0 ? null : (
        <details className="share-list">
          <summary>Revoked and expired ({ended.length})</summary>
          <ul>
            {ended.map((link) => (
              <li key={link.id}>{describe(link)}</li>
            ))}
          </ul>
        </details>
      )}
      <ConfirmDialog
        open={revoking !== null}
        title={type === "embed" ? "Revoke this embed?" : "Revoke this link?"}
        confirmLabel={type === "embed" ? "Revoke embed" : "Revoke link"}
        onConfirm={() => {
          if (revoking !== null) revoke(revoking);
          setRevoking(null);
        }}
        onCancel={() => setRevoking(null)}
      >
        {revoking === null ? null : (
          <p>
            “{labelOf(revoking)}” stops working for everyone right away, also where it is open now.
            This can’t be undone.
          </p>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={anySite !== null}
        title="Allow any website?"
        confirmLabel="Allow any website"
        onConfirm={() => {
          if (anySite === "create") create([ANY_ORIGIN]);
          else if (editing !== null) saveSites(editing.id, [ANY_ORIGIN]);
          setAnySite(null);
        }}
        onCancel={() => setAnySite(null)}
      >
        <p>
          Every website will be able to show this chart, with its live data, including sites you
          don’t know. List the sites instead if you know where it will appear.
        </p>
      </ConfirmDialog>
    </div>
  );
}

function SitesField({
  id,
  sites,
  error,
  autoFocus = false,
  onChange,
}: {
  id: string;
  sites: Sites;
  error: string | null;
  autoFocus?: boolean;
  onChange: (sites: Sites) => void;
}) {
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        Allowed sites
      </label>
      <textarea
        id={id}
        className="field-input share-sites"
        rows={3}
        placeholder="https://example.com"
        spellCheck={false}
        autoFocus={autoFocus}
        disabled={sites.any}
        value={sites.text}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={error === null ? `${id}-hint` : `${id}-hint ${id}-error`}
        onChange={(event) => onChange({ ...sites, text: event.target.value })}
      />
      <p id={`${id}-hint`} className="field-hint meta">
        One per line. Subdomains count as separate sites.
      </p>
      {error === null ? null : (
        <p id={`${id}-error`} className="field-error">
          <AlertIcon small />
          {error}
        </p>
      )}
      <label className="share-any">
        <input
          type="checkbox"
          checked={sites.any}
          onChange={(event) => onChange({ ...sites, any: event.target.checked })}
        />
        Any website
      </label>
    </div>
  );
}

/** The new link's address or snippet, with who it lets in above the copy button. */
function CreatedLink({
  created: { url, snippet },
  link,
  onFeedback,
}: {
  created: Created;
  link: ShareLinkSummary;
  onFeedback: (feedback: Feedback) => void;
}) {
  const id = useId();
  const value = snippet ?? url;
  const embed = snippet !== null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      onFeedback({ kind: "saved", text: embed ? "Code copied." : "Link copied." });
    } catch {
      onFeedback({ kind: "error", text: "Could not copy. Select the text and copy it." });
    }
  }

  const field = {
    id,
    className: "field-input",
    readOnly: true,
    value,
    "aria-describedby": `${id}-access ${id}-once`,
  };
  return (
    <div className="share-created">
      <label className="field-label" htmlFor={id}>
        {embed ? "Embed code" : "New link"}
      </label>
      <p id={`${id}-access`}>
        {audienceText(link)}. {embed ? `Sites: ${sitesText(link.allowedOrigins)}. ` : ""}
        {endText(link)}.
      </p>
      <div className="invites-link-row">
        {embed ? (
          <textarea {...field} rows={5} onFocus={(event) => event.target.select()} />
        ) : (
          <input {...field} type="text" onFocus={(event) => event.target.select()} />
        )}
        <button type="button" className="button" onClick={() => void copy()}>
          {embed ? "Copy code" : "Copy link"}
        </button>
      </div>
      <p id={`${id}-once`} className="meta">
        Copy it now. It isn’t shown again.
      </p>
    </div>
  );
}
