import { useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";

export const inspectorSections = [
  { id: "configure", label: "Configure" },
  { id: "comments", label: "Comments" },
  { id: "history", label: "History" },
] as const;

export type InspectorSectionId = (typeof inspectorSections)[number]["id"];

export type InspectorContent = Record<InspectorSectionId, ReactNode>;

/**
 * Configure, Comments, and History as tabs (WAI-ARIA tabs pattern: arrow keys,
 * Home, and End move between tabs; Tab moves into the panel).
 */
export function Inspector({
  content,
  active,
  onActiveChange,
  idPrefix,
}: {
  content: InspectorContent;
  active: InspectorSectionId;
  onActiveChange: (id: InspectorSectionId) => void;
  idPrefix: string;
}) {
  const tabs = useRef<Partial<Record<InspectorSectionId, HTMLButtonElement | null>>>({});

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = inspectorSections.findIndex((section) => section.id === active);
    const last = inspectorSections.length - 1;
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % inspectorSections.length
        : event.key === "ArrowLeft"
          ? (index + last) % inspectorSections.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const section = inspectorSections[next];
    if (section === undefined) return;
    onActiveChange(section.id);
    tabs.current[section.id]?.focus();
  }

  return (
    <div className="inspector">
      <div
        className="inspector-tabs"
        role="tablist"
        aria-label="Inspector"
        onKeyDown={handleKeyDown}
      >
        {inspectorSections.map((section) => {
          const selected = section.id === active;
          return (
            <button
              key={section.id}
              ref={(element) => {
                tabs.current[section.id] = element;
              }}
              type="button"
              role="tab"
              id={`${idPrefix}-tab-${section.id}`}
              aria-selected={selected}
              aria-controls={`${idPrefix}-panel-${section.id}`}
              tabIndex={selected ? 0 : -1}
              className="inspector-tab"
              onClick={() => onActiveChange(section.id)}
            >
              {section.label}
            </button>
          );
        })}
      </div>
      {inspectorSections.map((section) => (
        <div
          key={section.id}
          role="tabpanel"
          id={`${idPrefix}-panel-${section.id}`}
          aria-labelledby={`${idPrefix}-tab-${section.id}`}
          className="inspector-panel"
          hidden={section.id !== active}
          tabIndex={0}
        >
          {content[section.id]}
        </div>
      ))}
    </div>
  );
}
