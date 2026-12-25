import {
  chartAccessResponseSchema,
  memberListResponseSchema,
  shareLinkListResponseSchema,
  type Member,
  type ShareLinkSummary,
} from "@livecolab/shared";
import { useEffect, useId, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import { useAuth } from "../auth/AuthContext";
import { CloseIcon } from "../components/icons";
import { FailedState, FeedbackLine, LoadingSkeleton, type Feedback } from "../components/states";
import { Tabs } from "../components/Tabs";
import { getJson } from "../lib/api";
import { LinksPanel } from "./LinksPanel";
import { accessSummary, restrictionWarning } from "./manage";
import { PeoplePanel, type Access } from "./PeoplePanel";

const TABS = [
  { id: "people", label: "People" },
  { id: "links", label: "Links" },
  { id: "embeds", label: "Embeds" },
] as const;

interface Loaded {
  kind: "loaded";
  access: Access;
  members: Member[];
  links: ShareLinkSummary[];
}
type LoadState = { kind: "loading" } | Loaded | { kind: "failed" };

/**
 * Sharing one chart, for admins: who in the workspace may see and edit it, its share links, and
 * its embeds, with who can see it right now always on top (AUTH-05, COL-05, COL-06).
 */
export function ShareDialog({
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
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();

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

  function handleClose(event: SyntheticEvent<HTMLDialogElement>) {
    // React passes a nested dialog's close up to this one; only this dialog's own counts.
    if (event.target !== event.currentTarget) return;
    if (opener.current?.isConnected === true) opener.current.focus();
    opener.current = null;
    if (open) onClose();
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
          Share chart
        </h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
      {/* Mounted only while open: each opening loads afresh, and a new link's URL is let go. */}
      {open ? <ShareContent chartId={chartId} workspaceId={workspaceId} /> : null}
    </dialog>
  );
}

function ShareContent({ chartId, workspaceId }: { chartId: string; workspaceId: string }) {
  const { setUser } = useAuth();
  const id = useId();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [tab, setTab] = useState<(typeof TABS)[number]["id"]>("people");
  const [feedback, setFeedback] = useState<Feedback>(null);

  useEffect(() => {
    let active = true;
    const chartUrl = `/api/charts/${encodeURIComponent(chartId)}`;
    Promise.all([
      getJson(`${chartUrl}/access`),
      getJson(`/api/workspaces/${encodeURIComponent(workspaceId)}/members`),
      getJson(`${chartUrl}/share-links`),
    ]).then(
      (responses) => {
        if (!active) return;
        if (responses.some(({ status }) => status === 401)) {
          setUser(null);
          return;
        }
        const access = chartAccessResponseSchema.safeParse(responses[0].body).data?.access;
        const members = memberListResponseSchema.safeParse(responses[1].body).data?.members;
        const links = shareLinkListResponseSchema.safeParse(responses[2].body).data?.links;
        setState(
          access === undefined || members === undefined || links === undefined
            ? { kind: "failed" }
            : { kind: "loaded", access, members, links },
        );
      },
      () => {
        if (active) setState({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [chartId, workspaceId, attempt, setUser]);

  if (state.kind === "loading") return <LoadingSkeleton shape="table" label="Loading sharing" />;
  if (state.kind === "failed") {
    return (
      <FailedState
        title="Could not load sharing"
        headingLevel={3}
        onRetry={() => {
          setState({ kind: "loading" });
          setAttempt((n) => n + 1);
        }}
      >
        Check your connection and try again.
      </FailedState>
    );
  }

  const { access, members, links } = state;
  const update = (change: (loaded: Loaded) => Partial<Loaded>) =>
    setState((current) =>
      current.kind === "loaded" ? { ...current, ...change(current) } : current,
    );
  const linksPanel = (type: "link" | "embed") => (
    <LinksPanel
      type={type}
      chartId={chartId}
      links={links.filter((link) => link.type === type)}
      onChanged={(link) =>
        update((loaded) => ({
          links: loaded.links.some((item) => item.id === link.id)
            ? loaded.links.map((item) => (item.id === link.id ? link : item))
            : [link, ...loaded.links],
        }))
      }
      onFeedback={setFeedback}
    />
  );
  return (
    <>
      <p className="share-summary">{accessSummary(access, members, links)}</p>
      <FeedbackLine feedback={feedback} />
      <div>
        <Tabs
          tabs={TABS}
          label="Sharing"
          active={tab}
          onActiveChange={(next) => {
            setTab(next);
            setFeedback(null);
          }}
          idPrefix={id}
          content={{
            people: (
              <PeoplePanel
                chartId={chartId}
                access={access}
                members={members}
                warning={restrictionWarning(links)}
                onSaved={(saved) => update(() => ({ access: saved }))}
                onFeedback={setFeedback}
              />
            ),
            links: linksPanel("link"),
            embeds: linksPanel("embed"),
          }}
        />
      </div>
    </>
  );
}
