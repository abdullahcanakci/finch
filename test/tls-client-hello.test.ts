import { describe, expect, it } from "vitest";
import { buildClientHello } from "../src/lib/tls/client-hello";
import { TlsError } from "../src/lib/tls/errors";
import { parseHostname } from "../src/lib/tls/hostname";
import { ascii } from "./tls-helpers";

/** Reads a ClientHello the way a server would, checking every length on the way. */
function read(hello: Uint8Array) {
  let at = 0;
  const number = (size: number) => {
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + hello[at++]!;
    return value;
  };
  const take = (size: number) => hello.slice(at, (at += size));
  const u16s = (data: Uint8Array) => Array.from({ length: data.length / 2 }, (_, i) => (data[2 * i]! << 8) | data[2 * i + 1]!);

  const record = { type: number(1), version: number(2), length: number(2) };
  expect(record.length).toBe(hello.length - 5);
  expect(number(1)).toBe(1);
  expect(number(3)).toBe(hello.length - 9);
  const version = number(2);
  const random = take(32);
  const session = take(number(1));
  const ciphers = u16s(take(number(2)));
  const compression = [...take(number(1))];
  expect(number(2)).toBe(hello.length - at);
  const extensions = new Map<number, Uint8Array>();
  while (at < hello.length) extensions.set(number(2), take(number(2)));
  expect(at).toBe(hello.length);
  return { record, version, random, session, ciphers, compression, extensions };
}

describe("buildClientHello", () => {
  it("offers TLS 1.2 and nothing newer", () => {
    const hello = read(buildClientHello("status.example"));
    expect(hello.record.type).toBe(22);
    expect(hello.version).toBe(0x0303);
    expect(hello.extensions.has(43)).toBe(false); // supported_versions
    expect(hello.ciphers.filter((suite) => suite >> 8 === 0x13)).toEqual([]); // TLS 1.3 suites
    expect(hello.compression).toEqual([0]);
    expect(hello.session.length).toBe(0);
  });

  it("offers suites for RSA and ECDSA certificates", () => {
    const { ciphers } = read(buildClientHello("status.example"));
    expect(ciphers).toEqual(expect.arrayContaining([0xc02b, 0xc02f, 0xc02c, 0xc030, 0xcca8, 0xcca9, 0x009c, 0x002f]));
  });

  it("names the host in SNI, or leaves SNI out", () => {
    const sni = read(buildClientHello("status.example")).extensions.get(0)!;
    expect([...sni]).toEqual([0, 17, 0, 0, 14, ...ascii("status.example")]);
    expect(read(buildClientHello(null)).extensions.has(0)).toBe(false);
  });

  it("uses a new random each time", () => {
    expect(read(buildClientHello("a.example")).random).not.toEqual(read(buildClientHello("a.example")).random);
  });
});

describe("parseHostname", () => {
  it.each([
    ["Status.Example.", "status.example", "status.example"],
    ["münchen.example", "xn--mnchen-3ya.example", "xn--mnchen-3ya.example"],
    ["_a-b.example", "_a-b.example", "_a-b.example"],
    ["192.0.2.1", "192.0.2.1", null],
  ])("reads %s", (input, hostname, serverName) => {
    expect(parseHostname(input)).toEqual({ hostname, serverName });
  });

  it.each(["", ".", "a..example", "https://a.example", "a.example:443", "a.example/x", "a@b.example", "a b.example", "a.example\r\n", "[2001:db8::1]", "-a.example", `${"a".repeat(64)}.example`, Array(60).fill("abcd").join(".")])(
    "refuses %j",
    (input) => {
      expect(() => parseHostname(input)).toThrow(TlsError);
    },
  );
});
