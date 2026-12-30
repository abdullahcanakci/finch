import { buildClientHello } from "./client-hello";
import { TlsError, type TlsFailure } from "./errors";
import { HandshakeReader, type TlsVersion } from "./handshake";
import { parseHostname } from "./hostname";
import { parseCertificate, type CertificateInfo } from "./x509";

/** The part of a Workers `Socket` used here, so a test can stand in for one. */
export interface Duplex {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened?: Promise<unknown>;
  closed?: Promise<unknown>;
  close(): Promise<void>;
}

export type CertificateResult =
  | ({ ok: true; tlsVersion: TlsVersion } & CertificateInfo)
  | { ok: false; reason: TlsFailure; detail: string };

export interface ReadCertificateOptions {
  port?: number;
  /** For the whole attempt, connecting included. */
  timeoutMs?: number;
  /** Most bytes to read from the server. */
  maxBytes?: number;
}

const PROTOCOL_VERSION = 70;

/**
 * Asks a server for its certificate and hangs up. It sends one TLS 1.2 ClientHello over a plain
 * connection and reads the certificate the server answers with, which TLS 1.2 sends unencrypted.
 *
 * This says what the server presents, not whether it is trusted: no signature, chain or name is
 * checked. Never throws; `open` gets the normalized hostname.
 */
export async function readCertificate(
  open: (address: { hostname: string; port: number }) => Duplex,
  host: string,
  { port = 443, timeoutMs = 10_000, maxBytes = 65_536 }: ReadCertificateOptions = {},
): Promise<CertificateResult> {
  let socket: Duplex | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stage = "connect";
  let answered = false;
  try {
    const { hostname, serverName } = parseHostname(host);
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TlsError("timeout", `No certificate after ${timeoutMs} ms (${stage})`)), timeoutMs);
    });
    const step = <T>(name: string, work: Promise<T>): Promise<T> => {
      stage = name;
      return Promise.race([work, deadline]);
    };

    socket = open({ hostname, port });
    // A failed connection rejects these too; the step that notices reports it.
    socket.closed?.catch(() => {});
    if (socket.opened) await step("open", socket.opened);

    // The writable side stays open: closing it would end the connection before the answer.
    const writer = socket.writable.getWriter();
    await step("write", writer.write(buildClientHello(serverName)));

    reader = socket.readable.getReader();
    const handshake = new HandshakeReader(maxBytes);
    let tlsVersion: TlsVersion | undefined;
    for (;;) {
      const { done, value } = await step("read", reader.read());
      if (done) return { ok: false, reason: "closed", detail: `Closed by the server ${answered ? "before its certificate" : "without an answer"}` };
      answered = true;
      for (const event of handshake.push(value)) {
        if (event.type === "server_hello") tlsVersion = event.version;
        else if (event.type === "certificate") return { ok: true, tlsVersion: tlsVersion!, ...parseCertificate(event.chain[0]!) };
        // A warning, such as a name the server does not know, does not stop the handshake.
        else if (event.fatal) {
          const reason = event.code === PROTOCOL_VERSION ? "tls13_only" : "alert";
          return { ok: false, reason, detail: `${event.description} (level ${event.level}, code ${event.code})` };
        }
      }
    }
  } catch (error) {
    if (error instanceof TlsError) return { ok: false, reason: error.reason, detail: error.message };
    return { ok: false, reason: answered ? "closed" : "connect_failed", detail: `${stage}: ${describe(error)}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Not awaited: a peer that ignores the close must not hold the result back.
    reader?.cancel().catch(() => {});
    socket?.close().catch(() => {});
  }
}

const describe = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));
