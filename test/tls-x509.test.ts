import { describe, expect, it } from "vitest";
import { oidText, readAll, stringText, TAG, timeText } from "../src/lib/tls/der";
import { TlsError } from "../src/lib/tls/errors";
import { HandshakeReader } from "../src/lib/tls/handshake";
import { parseCertificate } from "../src/lib/tls/x509";
import { ascii, bytes, der, recorded } from "./tls-helpers";

function leaf(recording: Uint8Array): Uint8Array {
  const event = new HandshakeReader(65_536).push(recording).at(-1);
  if (event?.type !== "certificate") throw new Error("no certificate");
  return event.chain[0]!;
}

const time = (tag: number, text: string) => timeText({ tag, body: ascii(text) });

const CN = [0x55, 0x04, 0x03];
const name = (...attributes: [number[], number, Uint8Array][]) =>
  der(TAG.sequence, ...attributes.map(([oid, tag, value]) => der(TAG.set, der(TAG.sequence, der(TAG.oid, oid), der(tag, value)))));

/** A certificate with only the parts the reader looks at. */
function certificate({ version = true, subject = name([CN, TAG.utf8String, ascii("a.example")]), notAfter = der(TAG.utcTime, ascii("270101000000Z")), extensions = [] as Uint8Array[] } = {}) {
  return der(
    TAG.sequence,
    der(
      TAG.sequence,
      ...(version ? [der(0xa0, der(TAG.integer, [2]))] : []),
      der(TAG.integer, [1]),
      der(TAG.sequence),
      name(),
      der(TAG.sequence, der(TAG.utcTime, ascii("260101000000Z")), notAfter),
      subject,
      der(TAG.sequence),
      ...(extensions.length ? [der(0xa3, der(TAG.sequence, ...extensions))] : []),
    ),
  );
}

describe("parseCertificate", () => {
  it.each(["rsa", "ecdsa", "generalizedTime"] as const)("reads the recorded %s certificate as Node does", (which) => {
    expect(parseCertificate(leaf(recorded[which].bytes))).toEqual(recorded[which].info);
  });

  it("reads a version 1 certificate and one with no names", () => {
    expect(parseCertificate(certificate({ version: false, subject: name() }))).toEqual({
      notBefore: "2026-01-01T00:00:00.000Z",
      notAfter: "2027-01-01T00:00:00.000Z",
      subject: { commonName: null },
      issuer: { commonName: null, organization: null },
      names: [],
    });
  });

  it("takes only DNS names from subjectAltName, among other extensions", () => {
    const other = der(TAG.sequence, der(TAG.oid, [0x55, 0x1d, 0x0f]), der(TAG.octetString, [1]));
    const san = der(TAG.sequence, der(TAG.oid, [0x55, 0x1d, 0x11]), der(TAG.octetString, der(TAG.sequence, der(0x87, [192, 0, 2, 1]), der(0x82, ascii("a.example")), der(0x81, ascii("x@a.example")), der(0x82, ascii("*.a.example")))));
    expect(parseCertificate(certificate({ extensions: [other, san] })).names).toEqual(["a.example", "*.a.example"]);
  });

  it("throws only TlsError on a certificate cut or damaged anywhere", () => {
    const good = leaf(recorded.ecdsa.bytes);
    const attempt = (data: Uint8Array, what: string) => {
      try {
        parseCertificate(data);
      } catch (error) {
        expect(error, what).toBeInstanceOf(TlsError);
        return "refused";
      }
      return "read";
    };
    for (let length = 0; length < good.length; length++) {
      expect(attempt(good.subarray(0, length), `cut at ${length}`), `cut at ${length}`).toBe("refused");
    }
    for (let at = 0; at < good.length; at++) {
      for (const value of [0x00, 0x7f, 0x80, 0xff, good[at]! ^ 0x01]) {
        const damaged = good.slice();
        damaged[at] = value;
        attempt(damaged, `byte ${at} = ${value}`);
      }
    }
  });
});

describe("DER", () => {
  it("reads short and long lengths", () => {
    for (const size of [0, 1, 127, 128, 255, 256, 5000]) {
      expect(readAll(der(TAG.octetString, new Uint8Array(size)))[0]!.body.length).toBe(size);
    }
  });

  it.each([
    ["a tag alone", [0x30]],
    ["a length past the end", [0x30, 5, 1]],
    ["an indefinite length", [0x30, 0x80, 0, 0]],
    ["a length of four bytes", [0x30, 0x84, 0, 0, 0, 1, 1]],
    ["a length cut short", [0x30, 0x82, 1]],
    ["a multi-byte tag", [0x1f, 0x81, 1, 0]],
  ])("refuses %s", (_, data) => {
    expect(() => readAll(bytes(data))).toThrow(TlsError);
  });

  it("reads object identifiers", () => {
    expect(oidText(bytes(0x55, 0x1d, 0x11))).toBe("2.5.29.17");
    expect(oidText(bytes(0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b))).toBe("1.2.840.113549.1.1.11");
  });

  it("reads the string types found in names", () => {
    expect(stringText({ tag: TAG.utf8String, body: ascii("Zürich") })).toBe("Zürich");
    expect(stringText({ tag: TAG.printableString, body: ascii("Example") })).toBe("Example");
    expect(stringText({ tag: TAG.teletexString, body: bytes(0x5a, 0xfc) })).toBe("Zü");
    expect(stringText({ tag: TAG.bmpString, body: bytes(0, 0x5a, 0x01, 0x31) })).toBe("Zı");
    expect(() => stringText({ tag: TAG.bmpString, body: bytes(0) })).toThrow(TlsError);
    expect(stringText({ tag: TAG.integer, body: bytes(1) })).toBeNull();
  });

  it("reads both time encodings", () => {
    expect(time(TAG.utcTime, "270601123456Z")).toBe("2027-06-01T12:34:56.000Z");
    expect(time(TAG.utcTime, "491231235959Z")).toBe("2049-12-31T23:59:59.000Z");
    expect(time(TAG.utcTime, "500101000000Z")).toBe("1950-01-01T00:00:00.000Z");
    expect(time(TAG.generalizedTime, "20500101000000Z")).toBe("2050-01-01T00:00:00.000Z");
    expect(time(TAG.generalizedTime, "99991231235959Z")).toBe("9999-12-31T23:59:59.000Z");
    expect(time(TAG.generalizedTime, "20280229000000Z")).toBe("2028-02-29T00:00:00.000Z");
  });

  it.each([
    [TAG.utcTime, "2706011234Z"],
    [TAG.utcTime, "270601123456+0100"],
    [TAG.utcTime, "20270601123456Z"],
    [TAG.utcTime, "271301000000Z"],
    [TAG.utcTime, "270229000000Z"],
    [TAG.utcTime, ""],
    [TAG.generalizedTime, "20270601123456.5Z"],
    [TAG.generalizedTime, "270601123456Z"],
    [TAG.generalizedTime, "20270601250000Z"],
    [TAG.integer, "270601123456Z"],
  ])("refuses the time %i %j", (tag, text) => {
    expect(() => time(tag, text)).toThrow(TlsError);
  });
});
