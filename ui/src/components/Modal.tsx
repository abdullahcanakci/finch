import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { focusableIn } from "./focus";
import { CloseIcon } from "./Icons";
import { IconButton } from "./IconButton";
import { useClearToasts } from "./Toast";

export interface ModalProps {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  /** Buttons, right-aligned at the bottom. */
  footer?: ReactNode;
  /** `alertdialog` for confirmations: no close button, Esc still cancels. */
  role?: "dialog" | "alertdialog";
  /** Text under the title, linked with aria-describedby. */
  description?: ReactNode;
  /** What gets focus on open. Default: the first field, else the first button. */
  initialFocus?: RefObject<HTMLElement | null>;
  width?: "normal" | "narrow" | "wide";
}

/**
 * A modal dialog: focus moves in and is trapped, Esc closes, focus goes back where it was, and the
 * rest of the page is inert but for the toasts. Under 640px it is a full-screen sheet (CSS). Render it only while open.
 */
export function Modal({ title, onClose, children, footer, role = "dialog", description, initialFocus, width = "normal" }: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const clearToasts = useClearToasts();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const host = dialog.closest<HTMLElement>(".modal-host");
    clearToasts("dialog");

    // Make everything else inert so screen readers and Tab stay inside, and remember what we changed.
    const madeInert: HTMLElement[] = [];
    for (const child of document.body.children) {
      if (child instanceof HTMLElement && child !== host && !child.classList.contains("toasts") && !child.hasAttribute("inert")) {
        child.setAttribute("inert", "");
        madeInert.push(child);
      }
    }
    const scrollLock = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const target =
      initialFocus?.current ??
      dialog.querySelector<HTMLElement>("input, select, textarea") ??
      focusableIn(dialog).find((el) => !el.classList.contains("modal-close")) ??
      dialog;
    target.focus();

    return () => {
      for (const element of madeInert) element.removeAttribute("inert");
      document.body.style.overflow = scrollLock;
      if (previous && previous.isConnected) previous.focus();
    };
    // Runs once per open: the component is mounted only while the modal is open.
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      event.preventDefault();
      onCloseRef.current();
      return;
    }
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    event.stopPropagation();
    // A toast that comes while the dialog is open is one stop more, before the first.
    const items = [...[...document.querySelectorAll<HTMLElement>(".toasts")].flatMap(focusableIn), ...focusableIn(dialog)];
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !items.includes(active as HTMLElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !items.includes(active as HTMLElement))) {
      event.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="modal-host">
      <div className="modal-scrim" onMouseDown={() => onCloseRef.current()} aria-hidden="true" />
      <div
        ref={dialogRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        className={`modal modal-${width}`}
        onKeyDown={onKeyDown}
      >
        <div className="modal-head">
          <h2 id={titleId} className="modal-title">
            {title}
          </h2>
          {role === "dialog" && (
            <IconButton label="Close" className="modal-close" onClick={() => onCloseRef.current()}>
              <CloseIcon />
            </IconButton>
          )}
        </div>
        {description && (
          <div id={descriptionId} className="modal-description muted">
            {description}
          </div>
        )}
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
