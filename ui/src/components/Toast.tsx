import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/** `leaving`: news said on the way to another page, such as "Saved", which is still there on that page. */
type Tone = "info" | "error" | "leaving";

interface ToastItem {
  id: number;
  text: string;
  tone: Tone;
}

type Notify = (text: string, tone?: Tone) => void;

const ToastContext = createContext<Notify>(() => {});
const ClearContext = createContext<(why: "page" | "dialog") => void>(() => {});

const SHOW_MS = 5000;

/** What goes by itself, after a while. */
const passes = ({ tone }: ToastItem) => tone !== "error";

/**
 * Short confirmations ("Saved"), and errors that have no better place. News goes by itself; an error stays until it
 * is dismissed. Both go when the page is left or a dialog opens. At most one of each shows, the latest.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const notify = useCallback<Notify>((text, tone = "info") => {
    const item = { id: nextId.current++, text, tone };
    // An error first, so that it does not move when news comes and goes.
    setItems((list) => [...list.filter((other) => passes(other) !== passes(item)), item].sort((a, b) => Number(passes(a)) - Number(passes(b))));
    if (!passes(item)) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setItems((list) => list.filter((other) => !passes(other))), SHOW_MS);
  }, []);

  const clear = useCallback(
    (why: "page" | "dialog") =>
      setItems((list) =>
        list.length === 0 ? list : list.flatMap((item): ToastItem[] => (why === "page" && item.tone === "leaving" ? [{ ...item, tone: "info" }] : [])),
      ),
    [],
  );

  useEffect(() => () => clearTimeout(timer.current), []);

  const dismiss = (id: number) => setItems((list) => list.filter((item) => item.id !== id));

  return (
    <ToastContext.Provider value={notify}>
      <ClearContext.Provider value={clear}>
        {children}
        {/* Beside the app, not in it: a dialog makes everything else inert (Modal). */}
        {createPortal(
          <div className="toasts" role="status" aria-live="polite">
            {items.map((item) => (
              <div key={item.id} className={item.tone === "error" ? "toast toast-error" : "toast"}>
                <span>{item.text}</span>
                <button type="button" className="toast-close" aria-label="Dismiss" onClick={() => dismiss(item.id)}>
                  ×
                </button>
              </div>
            ))}
          </div>,
          document.body,
        )}
      </ClearContext.Provider>
    </ToastContext.Provider>
  );
}

export const useToast = (): Notify => useContext(ToastContext);

/** For the shell and dialogs: takes away what was said about what is now behind them. */
export const useClearToasts = () => useContext(ClearContext);
