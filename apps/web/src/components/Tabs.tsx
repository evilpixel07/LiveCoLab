import { useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";

/**
 * A row of tabs and their panels (WAI-ARIA tabs pattern: arrow keys, Home, and End move between
 * tabs; Tab moves into the panel). Hidden panels stay mounted, so they keep what was typed.
 */
export function Tabs<Id extends string>({
  tabs,
  label,
  content,
  active,
  onActiveChange,
  idPrefix,
}: {
  tabs: readonly { id: Id; label: string }[];
  /** Names the row of tabs. */
  label: string;
  content: Record<Id, ReactNode>;
  active: Id;
  onActiveChange: (id: Id) => void;
  idPrefix: string;
}) {
  const buttons = useRef<Partial<Record<Id, HTMLButtonElement | null>>>({});

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex((tab) => tab.id === active);
    const last = tabs.length - 1;
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (index + last) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const tab = tabs[next];
    if (tab === undefined) return;
    onActiveChange(tab.id);
    buttons.current[tab.id]?.focus();
  }

  return (
    <>
      <div className="inspector-tabs" role="tablist" aria-label={label} onKeyDown={handleKeyDown}>
        {tabs.map((tab) => {
          const selected = tab.id === active;
          return (
            <button
              key={tab.id}
              ref={(element) => {
                buttons.current[tab.id] = element;
              }}
              type="button"
              role="tab"
              id={`${idPrefix}-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`${idPrefix}-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              className="inspector-tab"
              onClick={() => onActiveChange(tab.id)}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`${idPrefix}-panel-${tab.id}`}
          aria-labelledby={`${idPrefix}-tab-${tab.id}`}
          className="inspector-panel"
          hidden={tab.id !== active}
          tabIndex={0}
        >
          {content[tab.id]}
        </div>
      ))}
    </>
  );
}
