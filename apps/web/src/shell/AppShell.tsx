import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { useAuth } from "../auth/AuthContext";
import { ChatPanel } from "../chat/ChatPanel";
import { useChat } from "../chat/ChatContext";
import {
  ChartIcon,
  ChatIcon,
  CloseIcon,
  DatasetIcon,
  MenuIcon,
  SettingsIcon,
} from "../components/icons";
import { Sheet } from "../components/Sheet";
import { useMediaQuery } from "../lib/useMediaQuery";
import { AccountMenu } from "./AccountMenu";
import { Inspector, inspectorSections } from "./Inspector";
import type { InspectorContent, InspectorSectionId } from "./Inspector";

/** Below this width the rail becomes a drawer and inspector sections open as sheets. */
export const NARROW_QUERY = "(max-width: 1023px)";

export interface RailLinks {
  charts: string;
  datasets: string;
  settings: string;
}

function Rail({ links, onNavigate }: { links: RailLinks; onNavigate?: () => void }) {
  const items = [
    { to: links.charts, label: "Charts", icon: <ChartIcon /> },
    { to: links.datasets, label: "Datasets", icon: <DatasetIcon /> },
    { to: links.settings, label: "Settings", icon: <SettingsIcon /> },
  ];
  return (
    <nav className="rail" aria-label="Workspace">
      <ul>
        {items.map((item) => (
          <li key={item.label}>
            <NavLink to={item.to} end className="rail-link" onClick={onNavigate}>
              {item.icon}
              <span>{item.label}</span>
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * The workspace layout: header, left rail, center canvas, and right inspector.
 * Pages fill the slots; empty slots keep their place in the header.
 */
export function AppShell({
  workspaceName,
  title,
  status,
  avatars,
  share,
  links,
  inspector,
  openSection = null,
  children,
}: {
  workspaceName: string;
  title: string;
  status?: ReactNode;
  avatars?: ReactNode;
  share?: ReactNode;
  links: RailLinks;
  inspector: InspectorContent;
  /** Opens a section when the page asks, such as Comments for a new comment; a new `seq` asks again.
   * A null `id` closes the sheet over a narrow page, to show the chart. */
  openSection?: { id: InspectorSectionId | null; seq: number } | null;
  children: ReactNode;
}) {
  const narrow = useMediaQuery(NARROW_QUERY);
  const guestExpiresAt = useAuth().user?.guestExpiresAt;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [activeSection, setActiveSection] = useState<InspectorSectionId>("configure");

  function showSection(id: InspectorSectionId) {
    setActiveSection(id);
    setSheetOpen(true);
  }

  const [askedSeq, setAskedSeq] = useState(0);
  if (openSection !== null && openSection.seq !== askedSeq) {
    setAskedSeq(openSection.seq);
    if (openSection.id !== null) setActiveSection(openSection.id);
    if (narrow) setSheetOpen(openSection.id !== null);
  }

  // The chat takes the inspector's place while it is open; the inspector stays as it was, hidden.
  const chat = useChat();
  const chatOpen = chat?.view.open === true;
  const chatStore = chat?.store;
  const chatButton = useRef<HTMLButtonElement>(null);
  // Focus moves into the chat only when this person opens it, not when the page changes under it.
  const [chatFocus, setChatFocus] = useState(false);
  function toggleChat() {
    setChatFocus(!chatOpen);
    chatStore?.setOpen(!chatOpen);
  }
  // A section the page asks for, such as Comments for a new comment, must be seen.
  useEffect(() => {
    if (askedSeq > 0) chatStore?.setOpen(false);
  }, [askedSeq, chatStore]);

  // In the header, or beside the inspector's sections where those open as sheets.
  const chatAction =
    chat === null ? null : (
      <button
        ref={chatButton}
        type="button"
        className="button"
        aria-label={
          chat.view.unread === 0
            ? "Chat"
            : `Chat, ${chat.view.unread} unread ${chat.view.unread === 1 ? "message" : "messages"}`
        }
        aria-haspopup={narrow ? "dialog" : undefined}
        aria-expanded={chatOpen}
        aria-controls={chatOpen ? "workspace-chat" : undefined}
        onClick={toggleChat}
      >
        <ChatIcon />
        Chat
        {chat.view.unread === 0 ? null : (
          <span className="chat-count">{chat.view.unread > 99 ? "99+" : chat.view.unread}</span>
        )}
      </button>
    );

  return (
    <div className="shell">
      <header className="shell-header">
        {narrow ? (
          <button
            type="button"
            className="icon-button"
            aria-label="Open navigation"
            aria-haspopup="dialog"
            aria-expanded={drawerOpen}
            aria-controls="navigation-drawer"
            onClick={() => setDrawerOpen(true)}
          >
            <MenuIcon />
          </button>
        ) : null}
        <div className="shell-context">
          <span className="shell-workspace meta">{workspaceName}</span>
          <div className="shell-title-row">
            <h1 className="shell-title panel-title" data-slot="title">
              {title}
            </h1>
            <div className="shell-slot" data-slot="status">
              {status}
            </div>
          </div>
        </div>
        <div className="shell-header-end">
          <div className="shell-slot" data-slot="avatars">
            {avatars}
          </div>
          <div className="shell-slot" data-slot="share">
            {share}
          </div>
          {narrow ? null : chatAction}
          <AccountMenu />
        </div>
      </header>
      <div className="shell-body">
        {narrow ? null : <Rail links={links} />}
        <main className="shell-canvas">
          {guestExpiresAt === undefined ? null : (
            <p className="shell-demo" role="note">
              This is your own demo. Things to try are in Chat. It is deleted on{" "}
              {new Date(guestExpiresAt).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
              .
            </p>
          )}
          {narrow ? (
            <div className="inspector-launchers">
              <div
                className="inspector-launcher-sections"
                role="group"
                aria-label="Inspector sections"
              >
                {inspectorSections.map((section) => (
                  <button
                    key={section.id}
                    type="button"
                    className="button"
                    aria-haspopup="dialog"
                    onClick={() => showSection(section.id)}
                  >
                    {section.label}
                  </button>
                ))}
              </div>
              {chatAction}
            </div>
          ) : null}
          <div className="shell-canvas-surface">{children}</div>
        </main>
        {narrow ? null : (
          <aside className="shell-inspector" aria-label="Inspector" hidden={chatOpen}>
            <Inspector
              content={inspector}
              active={activeSection}
              onActiveChange={setActiveSection}
              idPrefix="inspector"
            />
          </aside>
        )}
        {!narrow && chat !== null && chatOpen ? (
          <aside id="workspace-chat" className="shell-chat" aria-labelledby="workspace-chat-title">
            <div className="shell-chat-header">
              <h2 id="workspace-chat-title" className="panel-title">
                Workspace chat
              </h2>
              <button
                type="button"
                className="icon-button"
                aria-label="Close chat"
                onClick={() => {
                  chat.store.setOpen(false);
                  chatButton.current?.focus();
                }}
              >
                <CloseIcon />
              </button>
            </div>
            <ChatPanel store={chat.store} view={chat.view} focus={chatFocus} />
          </aside>
        ) : null}
      </div>
      {narrow ? (
        <>
          <Sheet
            id="navigation-drawer"
            side="left"
            title="Navigation"
            open={drawerOpen}
            onClose={() => setDrawerOpen(false)}
          >
            <p className="meta drawer-workspace">{workspaceName}</p>
            <Rail links={links} onNavigate={() => setDrawerOpen(false)} />
          </Sheet>
          <Sheet
            id="inspector-sheet"
            side="bottom"
            title="Inspector"
            open={sheetOpen}
            onClose={() => setSheetOpen(false)}
          >
            <Inspector
              content={inspector}
              active={activeSection}
              onActiveChange={setActiveSection}
              idPrefix="inspector-sheet"
            />
          </Sheet>
          {chat === null ? null : (
            <Sheet
              id="workspace-chat"
              side="bottom"
              title="Workspace chat"
              open={chatOpen}
              onClose={() => chat.store.setOpen(false)}
            >
              {chatOpen ? <ChatPanel store={chat.store} view={chat.view} focus={false} /> : null}
            </Sheet>
          )}
        </>
      ) : null}
    </div>
  );
}
