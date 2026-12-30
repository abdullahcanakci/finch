import { describe, expect, it } from "vitest";
import { readCertificate, type Duplex } from "../src/lib/tls/read-certificate";
import { ascii, bytes, chunksOf, fakeServer, record, recorded } from "./tls-helpers";

const HOST = "status.example";

describe("readCertificate", () => {
  it.each(["rsa", "ecdsa", "generalizedTime", "fragmented", "sniWarning"] as const)("returns the certificate of the recorded %s server", async (name) => {
    const { bytes: recording, info } = recorded[name];
    const server = fakeServer(chunksOf(recording, 100));
    expect(await readCertificate(server.open, HOST)).toEqual({ ok: true, tlsVersion: "TLSv1.2", ...info });
    expect(server.closes()).toBe(1);
  });

  it("connects to the normalized host on port 443 unless told otherwise, and sends one ClientHello", async () => {
    const server = fakeServer([recorded.rsa.bytes]);
    await readCertificate(server.open, "Status.Example.");
    await readCertificate(server.open, HOST, { port: 8443 });
    expect(server.opened).toEqual([{ hostname: HOST, port: 443 }, { hostname: HOST, port: 8443 }]);
    expect(server.sent).toHaveLength(2);
    expect(new TextDecoder().decode(server.sent[0])).toContain(HOST);
  });

  it("tells a server that only speaks TLS 1.3 from other refusals", async () => {
    expect(await readCertificate(fakeServer([recorded.tls13Only], { end: "close" }).open, HOST)).toEqual({
      ok: false,
      reason: "tls13_only",
      detail: "protocol_version (level 2, code 70)",
    });
    expect(await readCertificate(fakeServer([recorded.noSharedCipher], { end: "close" }).open, HOST)).toEqual({
      ok: false,
      reason: "alert",
      detail: "handshake_failure (level 2, code 40)",
    });
  });

  it("does not connect for something that is not a hostname", async () => {
    const server = fakeServer([]);
    expect(await readCertificate(server.open, "https://a.example/")).toMatchObject({ ok: false, reason: "bad_host" });
    expect(server.opened).toEqual([]);
  });

  it("reports a connection that fails at any step", async () => {
    const throws = () => {
      throw new TypeError("blocked");
    };
    expect(await readCertificate(throws, HOST)).toEqual({ ok: false, reason: "connect_failed", detail: "connect: TypeError: blocked" });

    const refused = (address: { hostname: string; port: number }): Duplex => ({
      ...fakeServer([]).open(address),
      opened: Promise.reject(new Error("refused")),
      closed: Promise.reject(new Error("refused")),
    });
    expect(await readCertificate(refused, HOST)).toEqual({ ok: false, reason: "connect_failed", detail: "open: Error: refused" });

    const lost = new Error("connection lost");
    expect(await readCertificate(fakeServer([], { end: lost }).open, HOST)).toEqual({ ok: false, reason: "connect_failed", detail: "read: Error: connection lost" });
  });

  it("reports a server that hangs up early", async () => {
    expect(await readCertificate(fakeServer([], { end: "close" }).open, HOST)).toMatchObject({ reason: "closed", detail: "Closed by the server without an answer" });
    const half = recorded.rsa.bytes.subarray(0, 200);
    expect(await readCertificate(fakeServer([half], { end: "close" }).open, HOST)).toMatchObject({ reason: "closed", detail: "Closed by the server before its certificate" });
  });

  it("times out on a silent server and on one that never connects", async () => {
    const silent = fakeServer([recorded.rsa.bytes.subarray(0, 200)]);
    expect(await readCertificate(silent.open, HOST, { timeoutMs: 20 })).toEqual({ ok: false, reason: "timeout", detail: "No certificate after 20 ms (read)" });
    expect(silent.closes()).toBe(1);

    const hanging = (address: { hostname: string; port: number }): Duplex => ({ ...fakeServer([]).open(address), opened: new Promise(() => {}) });
    expect(await readCertificate(hanging, HOST, { timeoutMs: 20 })).toMatchObject({ reason: "timeout", detail: "No certificate after 20 ms (open)" });
  });

  it("passes on what the parsers refuse", async () => {
    expect(await readCertificate(fakeServer([ascii("HTTP/1.1 400 Bad Request\r\n\r\n")]).open, HOST)).toMatchObject({ reason: "not_tls" });
    expect(await readCertificate(fakeServer([recorded.rsa.bytes]).open, HOST, { maxBytes: 300 })).toMatchObject({ reason: "too_large" });
    const hello = bytes(2, 0, 0, 38, 3, 3, new Uint8Array(33), 0xc0, 0x2f, 0);
    const junk = bytes(11, 0, 0, 10, 0, 0, 7, 0, 0, 4, ascii("junk"));
    expect(await readCertificate(fakeServer([record(22, bytes(hello, junk))]).open, HOST)).toMatchObject({ reason: "malformed" });
  });
});
