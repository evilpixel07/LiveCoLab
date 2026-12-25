import type { ReactNode } from "react";
import { Tabs } from "../components/Tabs";

export const inspectorSections = [
  { id: "configure", label: "Configure" },
  { id: "comments", label: "Comments" },
  { id: "history", label: "History" },
] as const;

export type InspectorSectionId = (typeof inspectorSections)[number]["id"];

export type InspectorContent = Record<InspectorSectionId, ReactNode>;

/** Configure, Comments, and History as tabs. */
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
  return (
    <div className="inspector">
      <Tabs
        tabs={inspectorSections}
        label="Inspector"
        content={content}
        active={active}
        onActiveChange={onActiveChange}
        idPrefix={idPrefix}
      />
    </div>
  );
}
