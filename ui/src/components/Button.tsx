import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Link, type LinkProps } from "react-router";
import { PlusIcon } from "./Icons";
import { Spinner } from "./Spinner";

/**
 * `filled` is the one main action of a screen; `outlined` everything else beside it or in a row. `text` is
 * for Cancel and toggles. `danger` is the filled button of a destructive confirmation, `danger-outlined` the
 * one that opens it. `small` fits a row.
 */
export type ButtonVariant = "filled" | "outlined" | "text" | "danger" | "danger-outlined";

interface Look {
  variant?: ButtonVariant;
  small?: boolean;
}

const look = ({ variant = "outlined", small }: Look, className?: string) =>
  ["btn", `btn-${variant}`, small ? "btn-small" : "", className].filter(Boolean).join(" ");

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, Look {
  /** Shows a spinner, sets aria-busy and blocks clicks; the label stays for screen readers. */
  busy?: boolean;
  children: ReactNode;
}

export function Button({ variant, small, busy = false, type = "button", className, children, onClick, ...rest }: ButtonProps) {
  return (
    <button
      type={type}
      className={look({ variant, small }, className)}
      aria-busy={busy || undefined}
      onClick={busy ? (event) => event.preventDefault() : onClick}
      {...rest}
    >
      {busy && <Spinner size={14} />}
      {children}
    </button>
  );
}

/** Goes somewhere, and looks like a button. */
export function ButtonLink({ variant, small, className, ...rest }: LinkProps & Look) {
  return <Link className={look({ variant, small }, typeof className === "string" ? className : undefined)} {...rest} />;
}

/** A list's "New ...", its page's one filled button. On a phone a plus; the words stay for screen readers. */
export function NewLink({ to, children }: { to: string; children: string }) {
  return (
    <ButtonLink variant="filled" to={to} className="new-link" title={children}>
      <PlusIcon />
      <span className="new-link-text">{children}</span>
    </ButtonLink>
  );
}
