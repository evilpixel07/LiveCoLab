import { useEffect, useRef } from "react";
import type { MouseEvent, ReactNode } from "react";
import { CloseIcon } from "./icons";

/**
 * A modal panel on the native <dialog> element: it traps focus, closes on Escape,
 * and makes the page behind it inert. `side` picks a left drawer or a bottom sheet.
 * When it closes, focus returns to the element that opened it.
 */
export function Sheet({
  open,
  onClose,
  title,
  side,
  id,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  side: "left" | "bottom";
  id?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  function handleClose() {
    opener.current?.focus();
    opener.current = null;
    onClose();
  }

  // A click on the backdrop lands on the dialog element itself.
  function handleClick(event: MouseEvent<HTMLDialogElement>) {
    if (event.target === event.currentTarget) onClose();
  }

  const titleId = `${id ?? side}-sheet-title`;
  return (
    <dialog
      ref={ref}
      id={id}
      className={`sheet sheet-${side}`}
      aria-labelledby={titleId}
      onClose={handleClose}
      onClick={handleClick}
    >
      <div className="sheet-content">
        <div className="sheet-header">
          <h2 id={titleId} className="panel-title">
            {title}
          </h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
