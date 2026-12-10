import { useEffect, useRef, useState } from "react";
import type { FocusEvent } from "react";
import { useAuth } from "../auth/AuthContext";
import { AlertIcon, UserIcon } from "../components/icons";
import { postJson } from "../lib/api";

/** Header menu with the signed-in account and the sign-out control. */
export function AccountMenu() {
  const { user, setUser } = useAuth();
  const [open, setOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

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

  if (!user) return null;

  function onBlur(event: FocusEvent<HTMLDivElement>) {
    // Tabbing out of the menu closes it.
    if (
      !(event.relatedTarget instanceof Node) ||
      !event.currentTarget.contains(event.relatedTarget)
    ) {
      setOpen(false);
    }
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    setError(null);
    try {
      const { status } = await postJson("/api/auth/logout");
      // 401 means the session had already ended; either way the user is signed out.
      if (status === 204 || status === 401) {
        setUser(null);
        return;
      }
      setError("Could not sign out. Try again.");
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="account-menu" ref={rootRef} onBlur={onBlur}>
      <button
        ref={buttonRef}
        type="button"
        className="icon-button"
        aria-label="Account menu"
        aria-expanded={open}
        aria-controls="account-menu-panel"
        onClick={() => setOpen((current) => !current)}
      >
        <UserIcon />
      </button>
      <div id="account-menu-panel" className="account-menu-panel" hidden={!open}>
        <p className="account-menu-name">{user.displayName}</p>
        <p className="meta account-menu-email">{user.email}</p>
        <button
          type="button"
          className="button account-menu-action"
          aria-disabled={signingOut || undefined}
          onClick={signOut}
        >
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
        {error === null ? null : (
          <p className="field-error" role="alert">
            <AlertIcon small />
            <span>{error}</span>
          </p>
        )}
      </div>
    </div>
  );
}
