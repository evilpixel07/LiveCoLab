import { useEffect, useId, useRef, type ReactNode } from "react";

/** A section that takes focus when it appears, so its news is read first. */
export function FocusedSection({
  title,
  tone,
  children,
}: {
  title: string;
  tone: "warning" | "danger" | "success";
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className={`import-panel import-panel-${tone}`} aria-labelledby={id}>
      <h3 id={id} ref={heading} tabIndex={-1} className="panel-title">
        {title}
      </h3>
      {children}
    </section>
  );
}
