/** Why no certificate could be read. */
export type TlsFailure =
  /** Not a hostname a TLS client can name. Nothing was sent. */
  | "bad_host"
  /** The connection was refused, blocked, or broke before the server sent anything. */
  | "connect_failed"
  | "timeout"
  /** The server hung up before its certificate arrived. */
  | "closed"
  /** The server refused the handshake with a fatal alert, named in `detail`. */
  | "alert"
  /** The alert that says it does not speak TLS 1.2 or older. */
  | "tls13_only"
  /** The first bytes are not TLS, for example a plain HTTP server on this port. */
  | "not_tls"
  | "too_large"
  | "malformed";

/** The only error the parsers here throw on bad input. */
export class TlsError extends Error {
  override name = "TlsError";
  readonly reason: TlsFailure;

  constructor(reason: TlsFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

export const malformed = (message: string) => new TlsError("malformed", message);
