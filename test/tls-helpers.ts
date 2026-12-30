import type { Duplex } from "../src/lib/tls/read-certificate";
import type { CertificateInfo } from "../src/lib/tls/x509";
import ecdsa from "./fixtures/tls/ecdsa.json";
import fragmented from "./fixtures/tls/fragmented.json";
import generalizedTime from "./fixtures/tls/generalized-time.json";
import noSharedCipher from "./fixtures/tls/no-shared-cipher.json";
import rsa from "./fixtures/tls/rsa.json";
import sniWarning from "./fixtures/tls/sni-warning.json";
import tls13Only from "./fixtures/tls/tls13-only.json";

const load = (fixture: { bytes: string }) => Uint8Array.from(atob(fixture.bytes), (c) => c.charCodeAt(0));
const withCertificate = <T extends { bytes: string; certificate: CertificateInfo & { sha256: string } }>(fixture: T) => {
  const { sha256, ...info } = fixture.certificate;
  return { bytes: load(fixture), sha256, info: info as CertificateInfo };
};

/**
 * What openssl s_server answered to our ClientHello (scripts/capture-tls-fixtures.mjs), with the
 * certificate's contents as Node's X.509 parser reads them.
 */
export const recorded = {
  rsa: withCertificate(rsa),
  ecdsa: withCertificate(ecdsa),
  generalizedTime: withCertificate(generalizedTime),
  fragmented: withCertificate(fragmented),
  sniWarning: withCertificate(sniWarning),
  tls13Only: load(tls13Only),
  noSharedCipher: load(noSharedCipher),
};

export const bytes = (...parts: (number | number[] | Uint8Array)[]) => new Uint8Array(parts.flatMap((part) => (typeof part === "number" ? [part] : [...part])));
export const ascii = (text: string) => new TextEncoder().encode(text);

/** A DER element with the shortest length encoding. */
export function der(tag: number, ...content: (number[] | Uint8Array)[]): Uint8Array {
  const body = bytes(...content);
  const n = body.length;
  return bytes(tag, n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff], body);
}

/** One TLS record; the version is TLS 1.2's. */
export const record = (type: number, body: Uint8Array) => bytes(type, 3, 3, body.length >> 8, body.length & 0xff, body);

/** The handshake bytes of a recording, without their records. */
export function handshakeBytes(recording: Uint8Array): Uint8Array {
  const bodies: Uint8Array[] = [];
  for (let at = 0; at < recording.length; ) {
    const length = (recording[at + 3]! << 8) | recording[at + 4]!;
    if (recording[at] === 22) bodies.push(recording.subarray(at + 5, at + 5 + length));
    at += 5 + length;
  }
  return bytes(...bodies);
}

export const chunksOf = (data: Uint8Array, size: number) =>
  Array.from({ length: Math.ceil(data.length / size) }, (_, i) => data.subarray(i * size, (i + 1) * size));

/** A server that answers the first write with these chunks. `end` says what it does afterwards. */
export function fakeServer(answer: Uint8Array[], { end = "wait" }: { end?: "wait" | "close" | Error } = {}) {
  const sent: Uint8Array[] = [];
  const opened: { hostname: string; port: number }[] = [];
  let closes = 0;
  const open = (address: { hostname: string; port: number }): Duplex => {
    opened.push(address);
    let out!: ReadableStreamDefaultController<Uint8Array>;
    return {
      readable: new ReadableStream<Uint8Array>({ start: (controller) => void (out = controller) }),
      writable: new WritableStream<Uint8Array>({
        write(chunk) {
          sent.push(chunk);
          for (const part of answer) out.enqueue(part);
          if (end === "close") out.close();
          else if (end instanceof Error) out.error(end);
        },
      }),
      opened: Promise.resolve({}),
      closed: new Promise(() => {}),
      close: async () => void closes++,
    };
  };
  return { open, sent, opened, closes: () => closes };
}
