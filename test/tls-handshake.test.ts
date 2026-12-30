import { describe, expect, it } from "vitest";
import { TlsError } from "../src/lib/tls/errors";
import { HandshakeReader, type HandshakeEvent } from "../src/lib/tls/handshake";
import { ascii, bytes, chunksOf, handshakeBytes, record, recorded } from "./tls-helpers";

const LIMIT = 65_536;

function readAll(chunks: Uint8Array[], limit = LIMIT): HandshakeEvent[] {
  const reader = new HandshakeReader(limit);
  return chunks.flatMap((chunk) => reader.push(chunk));
}

function failure(chunks: Uint8Array[], limit = LIMIT): string {
  try {
    readAll(chunks, limit);
  } catch (error) {
    expect(error).toBeInstanceOf(TlsError);
    return (error as TlsError).reason;
  }
  return "none";
}

const sha256 = async (data: Uint8Array) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (byte) => byte.toString(16).padStart(2, "0")).join("");

const leaf = (events: HandshakeEvent[]) => {
  const event = events.at(-1);
  if (event?.type !== "certificate") throw new Error("no certificate");
  return event.chain[0]!;
};

/** Every event and byte as text: toEqual on byte arrays is too slow to run at each split. */
const text = (events: HandshakeEvent[]) =>
  JSON.stringify(events, (_, value) => (value instanceof Uint8Array ? new TextDecoder("latin1").decode(value) : value));

const message = (type: number, body: Uint8Array) => bytes(type, 0, body.length >> 8, body.length & 0xff, body);
const HELLO = message(2, bytes(3, 3, new Uint8Array(32), 0, 0xc0, 0x2f, 0));

describe("HandshakeReader", () => {
  it.each([
    ["rsa", 2],
    ["ecdsa", 1],
    ["generalizedTime", 1],
    ["fragmented", 2],
  ] as const)("reads the recorded %s server", async (name, certificates) => {
    const { bytes: recording, sha256: expected } = recorded[name];
    const events = readAll([recording]);
    expect(events.map((event) => event.type)).toEqual(["server_hello", "certificate"]);
    expect(events[0]).toEqual({ type: "server_hello", version: "TLSv1.2" });
    expect(await sha256(leaf(events))).toBe(expected);
    expect(events[1]).toHaveProperty("chain.length", certificates);
  });

  it("gives the same answer wherever the stream is split", () => {
    for (const { bytes: recording } of [recorded.rsa, recorded.fragmented, recorded.sniWarning]) {
      const whole = text(readAll([recording]));
      for (let at = 0; at <= recording.length; at++) {
        expect(text(readAll([recording.subarray(0, at), recording.subarray(at)])), `split at ${at}`).toBe(whole);
      }
      expect(text(readAll(chunksOf(recording, 1)))).toBe(whole);
    }
  });

  it("joins handshake messages cut anywhere across records", () => {
    const whole = readAll([recorded.rsa.bytes]);
    const messages = handshakeBytes(recorded.rsa.bytes);
    for (const size of [1, 3, 100, 1000, 16_384]) {
      const records = chunksOf(messages, size).map((part) => record(22, part));
      expect(readAll([bytes(...records)]), `records of ${size}`).toEqual(whole);
    }
  });

  it("reports the alerts of servers that refuse", () => {
    expect(readAll([recorded.tls13Only])).toEqual([{ type: "alert", fatal: true, level: 2, code: 70, description: "protocol_version" }]);
    expect(readAll([recorded.noSharedCipher])).toEqual([{ type: "alert", fatal: true, level: 2, code: 40, description: "handshake_failure" }]);
    expect(readAll([record(21, bytes(2, 199))])).toEqual([{ type: "alert", fatal: true, level: 2, code: 199, description: "alert 199" }]);
    expect(readAll([record(21, bytes(1, 0))])[0]).toMatchObject({ fatal: true, description: "close_notify" });
  });

  it("reads on after a warning", async () => {
    const events = readAll([recorded.sniWarning.bytes]);
    expect(events[0]).toEqual({ type: "alert", fatal: false, level: 1, code: 112, description: "unrecognized_name" });
    expect(await sha256(leaf(events))).toBe(recorded.sniWarning.sha256);
  });

  it("names older versions", () => {
    for (const [minor, version] of [[0, "SSLv3"], [1, "TLSv1.0"], [2, "TLSv1.1"]] as const) {
      const hello = HELLO.slice();
      hello[5] = minor;
      expect(readAll([record(22, hello)])).toEqual([{ type: "server_hello", version }]);
    }
  });

  it("says nothing yet when the stream is cut short", () => {
    const { bytes: recording } = recorded.ecdsa;
    const messages = handshakeBytes(recording);
    const certificateEnd = 4 + messages[3]! + 4 + ((messages[4 + messages[3]! + 2]! << 8) | messages[4 + messages[3]! + 3]!);
    const cut = record(22, messages.subarray(0, certificateEnd - 1));
    expect(readAll([cut])).toEqual([{ type: "server_hello", version: "TLSv1.2" }]);
    expect(readAll([])).toEqual([]);
  });

  it("tells other protocols from broken TLS", () => {
    expect(failure([ascii("HTTP/1.1 400 Bad Request\r\n\r\n")])).toBe("not_tls");
    expect(failure([ascii("SSH-2.0-x\r\n")])).toBe("not_tls");
    expect(failure([bytes(22, 9)])).toBe("not_tls");
    expect(failure([record(22, HELLO), ascii("HTTP/1.1")])).toBe("malformed");
  });

  it.each([
    ["a record over 16 KB", bytes(22, 3, 3, 0x40, 0x01)],
    ["application data", record(23, bytes(1))],
    ["an alert of three bytes", record(21, bytes(2, 40, 0))],
    ["a certificate before the hello", record(22, message(11, bytes(0, 0, 0)))],
    ["two hellos", record(22, bytes(HELLO, HELLO))],
    ["a hello that is too short", record(22, message(2, bytes(3, 3)))],
    ["an unknown version", record(22, message(2, bytes(3, 9, new Uint8Array(33))))],
    ["a handshake without a certificate", record(22, bytes(HELLO, message(14, bytes())))],
    ["an empty certificate list", record(22, bytes(HELLO, message(11, bytes(0, 0, 0))))],
    ["a list longer than its message", record(22, bytes(HELLO, message(11, bytes(0, 0, 9, 0, 0, 1, 1))))],
    ["a certificate longer than its list", record(22, bytes(HELLO, message(11, bytes(0, 0, 4, 0, 0, 9, 1))))],
    ["a list that ends inside a length", record(22, bytes(HELLO, message(11, bytes(0, 0, 2, 0, 0))))],
  ])("refuses %s", (_, data) => {
    expect(failure([data])).toBe("malformed");
  });

  it("stops at the byte limit", () => {
    // A message that says it is too long is refused before it is read.
    expect(failure([record(22, bytes(HELLO, 11, 0xff, 0xff, 0xff))])).toBe("too_large");
    // An endless stream of valid, useless records.
    const helloRequests = record(22, new Uint8Array(400));
    expect(failure(Array(20).fill(helloRequests), 4096)).toBe("too_large");
    expect(failure([recorded.rsa.bytes], 500)).toBe("too_large");
    expect(failure([record(22, bytes(HELLO, message(11, bytes(0, 0, 33 * 3, new Uint8Array(33 * 3)))))])).toBe("too_large");
  });

  it("accepts a certificate that arrived within the limit, whatever follows it", () => {
    const { bytes: recording } = recorded.rsa;
    expect(readAll([bytes(recording, new Uint8Array(5000))], recording.length)).toEqual(readAll([recording]));
  });

  it("ignores everything after the certificate or a fatal alert", () => {
    const reader = new HandshakeReader(LIMIT);
    reader.push(recorded.rsa.bytes);
    expect(reader.push(ascii("garbage"))).toEqual([]);
    expect(readAll([bytes(recorded.tls13Only, ascii("garbage"))])).toHaveLength(1);
  });
});
