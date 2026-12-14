import { useEffect, useId, useRef } from "react";
import type { ReactNode, SyntheticEvent } from "react";

/**
 * A modal confirmation on the native <dialog> element (focus trap, Escape to cancel, inert
 * page). Focus starts on Cancel, the safe choice, and returns to the opener when it closes.
 */
export function ConfirmDialog({
  open,
  title,
  confirmLabel,
  onConfirm,
  onCancel,
  children,
}: {
  open: boolean;
  title: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const bodyId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
      cancel.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  function handleClose(event: SyntheticEvent<HTMLDialogElement>) {
    // React passes a nested dialog's close up to this one; only this dialog's own counts.
    if (event.target !== event.currentTarget) return;
    // The opener may be gone (its row was deleted); then focus falls back to the page.
    if (opener.current?.isConnected === true) opener.current.focus();
    opener.current = null;
    if (open) onCancel();
  }

  return (
    <dialog
      ref={ref}
      className="confirm-dialog"
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onClose={handleClose}
    >
      <h2 id={titleId} className="panel-title">
        {title}
      </h2>
      <p id={bodyId}>{children}</p>
      <div className="confirm-dialog-actions">
        <button ref={cancel} type="button" className="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="button button-danger" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
