import { useState } from "react";
import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { ChartIcon, DatasetIcon, MenuIcon, SettingsIcon } from "../components/icons";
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
  /** Opens a section when the page asks, such as Comments for a new comment; a new `seq` asks again. */
  openSection?: { id: InspectorSectionId; seq: number } | null;
  children: ReactNode;
}) {
  const narrow = useMediaQuery(NARROW_QUERY);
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
    setActiveSection(openSection.id);
    if (narrow) setSheetOpen(true);
  }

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
          <AccountMenu />
        </div>
      </header>
      <div className="shell-body">
        {narrow ? null : <Rail links={links} />}
        <main className="shell-canvas">
          {narrow ? (
            <div className="inspector-launchers" role="group" aria-label="Inspector sections">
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
          ) : null}
          <div className="shell-canvas-surface">{children}</div>
        </main>
        {narrow ? null : (
          <aside className="shell-inspector" aria-label="Inspector">
            <Inspector
              content={inspector}
              active={activeSection}
              onActiveChange={setActiveSection}
              idPrefix="inspector"
            />
          </aside>
        )}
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
        </>
      ) : null}
    </div>
  );
}
