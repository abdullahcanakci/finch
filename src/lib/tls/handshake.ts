import { malformed, TlsError } from "./errors";

export type TlsVersion = "SSLv3" | "TLSv1.0" | "TLSv1.1" | "TLSv1.2";

export type HandshakeEvent =
  | { type: "server_hello"; version: TlsVersion }
  /** Leaf first, as DER. */
  | { type: "certificate"; chain: Uint8Array[] }
  | { type: "alert"; fatal: boolean; level: number; code: number; description: string };

const VERSIONS: Record<number, TlsVersion> = { 0x0300: "SSLv3", 0x0301: "TLSv1.0", 0x0302: "TLSv1.1", 0x0303: "TLSv1.2" };

const ALERTS: Record<number, string> = {
  0: "close_notify",
  10: "unexpected_message",
  20: "bad_record_mac",
  22: "record_overflow",
  40: "handshake_failure",
  42: "bad_certificate",
  43: "unsupported_certificate",
  47: "illegal_parameter",
  48: "unknown_ca",
  49: "access_denied",
  50: "decode_error",
  51: "decrypt_error",
  70: "protocol_version",
  71: "insufficient_security",
  80: "internal_error",
  86: "inappropriate_fallback",
  90: "user_canceled",
  109: "missing_extension",
  110: "unsupported_extension",
  112: "unrecognized_name",
  116: "certificate_required",
  120: "no_application_protocol",
};

const RECORD = { alert: 21, handshake: 22 };
const MESSAGE = { helloRequest: 0, serverHello: 2, certificate: 11 };

const MAX_RECORD = 16384;
const MAX_CHAIN = 32;

const u16 = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
const u24 = (b: Uint8Array, at: number) => (b[at]! << 16) | u16(b, at + 1);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/**
 * Reads the plaintext start of a server's TLS 1.2 handshake from chunks split anywhere, and stops
 * at the certificate. Throws a TlsError when the bytes are not that.
 */
export class HandshakeReader {
  /** Bytes of a record that has not fully arrived. */
  private pending: Uint8Array = new Uint8Array();
  /** Payload of handshake records not yet used: a message may span records, or share one. */
  private messages: Uint8Array = new Uint8Array();
  private received = 0;
  private sawRecord = false;
  private sawHello = false;
  private done = false;

  constructor(private readonly maxBytes: number) {}

  /** What this chunk completed, in order. Nothing more comes after the certificate or a fatal alert. */
  push(chunk: Uint8Array): HandshakeEvent[] {
    if (this.done) return [];
    this.received += chunk.length;
    // Parsed before the cap is checked, so a certificate that arrived within it still counts.
    this.pending = concat(this.pending, chunk.subarray(0, Math.max(0, chunk.length - Math.max(0, this.received - this.maxBytes))));

    const events: HandshakeEvent[] = [];
    while (!this.done) {
      const record = this.nextRecord();
      if (!record) break;
      if (record.type === RECORD.alert) events.push(this.alert(record.body));
      else {
        this.messages = concat(this.messages, record.body);
        this.readMessages(events);
      }
    }
    if (!this.done && this.received > this.maxBytes) {
      throw new TlsError("too_large", `No certificate in the first ${this.maxBytes} bytes`);
    }
    return events;
  }

  private nextRecord(): { type: number; body: Uint8Array } | null {
    const b = this.pending;
    if (b.length === 0) return null;
    const type = b[0]!;
    const known = type >= 20 && type <= 23;
    if (!known || (b.length > 1 && b[1] !== 3)) {
      if (!this.sawRecord) throw new TlsError("not_tls", "The server did not answer with TLS");
      throw malformed("Not a TLS record");
    }
    if (type !== RECORD.alert && type !== RECORD.handshake) throw malformed(`Unexpected record type ${type} before the certificate`);
    if (b.length < 5) return null;
    const length = u16(b, 3);
    if (length > MAX_RECORD) throw malformed(`Record of ${length} bytes`);
    if (b.length < 5 + length) return null;
    this.pending = b.subarray(5 + length);
    this.sawRecord = true;
    return { type, body: b.subarray(5, 5 + length) };
  }

  private alert(body: Uint8Array): HandshakeEvent {
    if (body.length !== 2) throw malformed("Alert of the wrong length");
    const [level, code] = [body[0]!, body[1]!];
    // close_notify is sent as a warning, but nothing follows it.
    const fatal = level !== 1 || code === 0;
    if (fatal) this.done = true;
    return { type: "alert", fatal, level, code, description: ALERTS[code] ?? `alert ${code}` };
  }

  private readMessages(events: HandshakeEvent[]): void {
    while (!this.done && this.messages.length >= 4) {
      const type = this.messages[0]!;
      const length = u24(this.messages, 1);
      if (length > this.maxBytes) throw new TlsError("too_large", `Handshake message of ${length} bytes`);
      if (this.messages.length < 4 + length) return;
      const body = this.messages.subarray(4, 4 + length);
      this.messages = this.messages.subarray(4 + length);

      if (type === MESSAGE.helloRequest) continue;
      if (type === MESSAGE.serverHello && !this.sawHello) {
        this.sawHello = true;
        events.push({ type: "server_hello", version: readVersion(body) });
      } else if (type === MESSAGE.certificate && this.sawHello) {
        this.done = true;
        events.push({ type: "certificate", chain: readChain(body) });
      } else throw malformed(`Unexpected handshake message ${type} before the certificate`);
    }
  }
}

function readVersion(body: Uint8Array): TlsVersion {
  // version, random, session id length
  if (body.length < 35) throw malformed("ServerHello too short");
  const version = VERSIONS[u16(body, 0)];
  if (!version) throw malformed(`Unknown TLS version 0x${u16(body, 0).toString(16)}`);
  return version;
}

function readChain(body: Uint8Array): Uint8Array[] {
  if (body.length < 3 || u24(body, 0) !== body.length - 3) throw malformed("Certificate list of the wrong length");
  const chain: Uint8Array[] = [];
  for (let at = 3; at < body.length; ) {
    if (chain.length === MAX_CHAIN) throw new TlsError("too_large", `More than ${MAX_CHAIN} certificates`);
    if (at + 3 > body.length) throw malformed("Certificate list cut short");
    const end = at + 3 + u24(body, at);
    if (end > body.length) throw malformed("Certificate runs past its list");
    chain.push(body.slice(at + 3, end));
    at = end;
  }
  if (chain.length === 0) throw malformed("The server sent no certificate");
  return chain;
}
