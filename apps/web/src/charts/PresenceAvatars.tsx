import type { PresenceUser } from "@livecolab/shared";
import { useEffect, useId, useRef, useState, type FocusEvent } from "react";

/** Avatars shown before the rest are counted as "+N" (PROPOSAL). */
const SHOWN = 3;

/** Up to two initials from a display name. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words.at(-1)] : [words[0]];
  return letters
    .map((word) => (word === undefined ? "" : (Array.from(word)[0] ?? "")))
    .join("")
    .toLocaleUpperCase();
}

/** "Ana", "Ana and Ben", "Ana, Ben, and Cy". */
function namesText(names: readonly string[]): string {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1) ?? ""}`;
}

/**
 * The header's avatar stack (AC-COL-01-1, DESIGN.md "Presence and chat"): the other people on
 * this chart now, each in their color. Focus names them all; a click opens the list of names.
 * Nobody else here, no stack.
 */
export function PresenceAvatars({ users }: { users: readonly PresenceUser[] }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!(event.target instanceof Node) || !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (users.length === 0) return null;

  function onBlur(event: FocusEvent<HTMLDivElement>) {
    if (
      !(event.relatedTarget instanceof Node) ||
      !event.currentTarget.contains(event.relatedTarget)
    ) {
      setOpen(false);
    }
  }

  const shown = users.slice(0, users.length > SHOWN ? SHOWN - 1 : SHOWN);
  const more = users.length - shown.length;
  return (
    <div className="presence" ref={rootRef} onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        className="presence-button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        {/* The name says who; the initials are what is seen, so they are not read twice. */}
        <span className="visually-hidden">{`Also on this chart: ${namesText(users.map((user) => user.name))}`}</span>
        {shown.map((user) => (
          <span
            key={user.userId}
            className={`presence-avatar presence-color-${user.color}`}
            aria-hidden="true"
          >
            {initialsOf(user.name)}
          </span>
        ))}
        {more > 0 ? (
          <span className="presence-avatar presence-more" aria-hidden="true">
            +{more}
          </span>
        ) : null}
      </button>
      <div id={panelId} className="presence-panel" hidden={!open}>
        <p className="meta">On this chart now</p>
        <ul className="presence-list">
          {users.map((user) => (
            <li key={user.userId}>
              <span className={`presence-dot presence-color-${user.color}`} aria-hidden="true" />
              {user.name}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
