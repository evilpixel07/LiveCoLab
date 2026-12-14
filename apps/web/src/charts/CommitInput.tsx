import { useId, useState } from "react";
import type { KeyboardEvent } from "react";
import { AlertIcon } from "../components/icons";

/**
 * A text input that keeps the user's draft while they type and commits it on Enter or when
 * focus leaves; Escape drops the draft. Without a draft it shows the rendered value, so edits by
 * others appear in fields the user is not editing. A refused draft stays visible with its error.
 */
export function CommitInput({
  id,
  label,
  value,
  disabled,
  onCommit,
  className,
  numeric = false,
  maxLength,
  describedBy,
}: {
  id?: string;
  label?: string;
  value: string;
  disabled: boolean;
  /** Returns an error to show, or null when the draft was accepted. */
  onCommit: (draft: string) => string | null;
  className: string;
  numeric?: boolean;
  maxLength?: number;
  describedBy?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  function commit() {
    if (draft === null) return;
    const result = draft === value ? null : onCommit(draft);
    setError(result);
    if (result === null) setDraft(null);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      setDraft(null);
      setError(null);
    }
  }

  const description = [describedBy, error === null ? undefined : errorId]
    .filter((part) => part !== undefined)
    .join(" ");
  return (
    <>
      <input
        id={id}
        className={className}
        type="text"
        inputMode={numeric ? "decimal" : undefined}
        aria-label={label}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={description === "" ? undefined : description}
        value={draft ?? value}
        disabled={disabled}
        maxLength={maxLength}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={commit}
      />
      {error === null ? null : (
        <span className="field-error meta" id={errorId}>
          <AlertIcon small />
          {error}
        </span>
      )}
    </>
  );
}
