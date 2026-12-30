import { describe, expect, it, vi } from "vitest";
import pkg from "../package.json";
import { checkHttp, errorKind, type HttpConfig, MAX_BODY_BYTES, MAX_REDIRECTS } from "../src/checks/http";
import { parseStatuses, statusMatches } from "../src/lib/status-codes";
import { fakeFetch } from "./helpers";

const config = (fields: Partial<HttpConfig> = {}): HttpConfig => ({
  url: "https://site.example/health",
  method: "GET",
  expected_status: "200-299",
  body_contains: null,
  timeout_seconds: 10,
  failure_threshold: 2,
  watch_certificate: false,
  ...fields,
});
const redirect = (to: string, status = 302) => new Response(null, { status, headers: { Location: to } });

describe("checkHttp", () => {
  it("passes on an expected status, and names Finch and its version", async () => {
    const { fetcher, calls } = fakeFetch(() => new Response("hello"));
    expect(await checkHttp(config(), { fetcher, colo: "IST" })).toMatchObject({ ok: true, status: 200, error: null, colo: "IST" });
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0]!.init.headers).get("User-Agent")).toBe(`Finch/${pkg.version} (uptime monitor)`);
    expect(calls[0]!.init).toMatchObject({ method: "GET", redirect: "manual" });
  });

  it("fails on another status", async () => {
    const { fetcher } = fakeFetch(() => new Response("", { status: 503 }));
    expect(await checkHttp(config(), { fetcher })).toMatchObject({ ok: false, status: 503, error: "bad_status" });
    expect((await checkHttp(config({ expected_status: "200, 500-503" }), { fetcher })).ok).toBe(true);
  });

  it("measures how long it took", async () => {
    let time = 1000;
    const { fetcher } = fakeFetch(() => ((time += 230), new Response("")));
    expect((await checkHttp(config(), { fetcher, now: () => time })).duration_ms).toBe(230);
  });

  it("follows redirects up to the limit, and turns a POST into a GET as browsers do", async () => {
    const chain = (length: number) =>
      fakeFetch((url) => {
        const step = Number(new URL(url).searchParams.get("n") ?? 0);
        return step < length ? redirect(`/next?n=${step + 1}`) : new Response("there");
      });
    const within = chain(MAX_REDIRECTS);
    expect(await checkHttp(config({ method: "POST" }), { fetcher: within.fetcher })).toMatchObject({ ok: true, status: 200 });
    expect(within.calls.map((call) => call.init.method)).toEqual(["POST", ...Array(MAX_REDIRECTS).fill("GET")]);
    const beyond = chain(MAX_REDIRECTS + 1);
    expect(await checkHttp(config(), { fetcher: beyond.fetcher })).toMatchObject({ ok: false, status: 302, error: "bad_status" });
    expect(beyond.calls).toHaveLength(MAX_REDIRECTS + 1);
    const kept = fakeFetch((url) => (url.endsWith("/health") ? redirect("/b", 308) : new Response("")));
    await checkHttp(config({ method: "POST" }), { fetcher: kept.fetcher });
    expect(kept.calls.map((call) => call.init.method)).toEqual(["POST", "POST"]);
  });

  it("does not follow an expected redirect, nor one to another scheme or with credentials", async () => {
    const expected = fakeFetch(() => redirect("https://other.example/", 301));
    expect(await checkHttp(config({ expected_status: "301" }), { fetcher: expected.fetcher })).toMatchObject({ ok: true, status: 301 });
    expect(expected.calls).toHaveLength(1);
    for (const target of ["ftp://site.example/", "https://user:secret@site.example/", "http://["]) {
      const { fetcher, calls } = fakeFetch(() => redirect(target));
      expect(await checkHttp(config(), { fetcher })).toMatchObject({ ok: false, status: 302 });
      expect(calls).toHaveLength(1);
    }
  });

  it("looks for text in the body, also across chunks and with multi-byte characters", async () => {
    const body = (...chunks: Uint8Array[]) =>
      new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } }));
    const bytes = new TextEncoder().encode("status: çalışıyor.");
    for (let cut = 1; cut < bytes.length; cut++) {
      const { fetcher } = fakeFetch(() => body(bytes.slice(0, cut), bytes.slice(cut)));
      expect((await checkHttp(config({ body_contains: "çalışıyor" }), { fetcher })).ok, `cut at ${cut}`).toBe(true);
    }
    const { fetcher } = fakeFetch(() => new Response("maintenance"));
    expect(await checkHttp(config({ body_contains: "ok" }), { fetcher })).toMatchObject({ ok: false, status: 200, error: "body_mismatch" });
    const empty = fakeFetch(() => new Response(null, { status: 204 }));
    expect((await checkHttp(config({ body_contains: "ok" }), { fetcher: empty.fetcher })).error).toBe("body_mismatch");
  });

  it("stops reading once the text is found, and at the byte cap", async () => {
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const endless = (first?: string) => {
      let sent = 0;
      const cancelled = vi.fn();
      const stream = new ReadableStream({
        pull(controller) {
          controller.enqueue(first && !sent ? new TextEncoder().encode(first) : chunk);
          sent++;
        },
        cancel: cancelled,
      });
      return { response: new Response(stream), sent: () => sent, cancelled };
    };
    const never = endless();
    expect((await checkHttp(config({ body_contains: "needle" }), { fetcher: fakeFetch(() => never.response).fetcher })).error).toBe("body_mismatch");
    expect(never.sent()).toBeLessThanOrEqual(MAX_BODY_BYTES / chunk.length + 2);
    expect(never.cancelled).toHaveBeenCalled();
    const early = endless("a needle");
    expect((await checkHttp(config({ body_contains: "needle" }), { fetcher: fakeFetch(() => early.response).fetcher })).ok).toBe(true);
    expect(early.sent()).toBeLessThanOrEqual(3);
  });

  it("gives back every body it does not read", async () => {
    const answer = (status: number, headers: Record<string, string> = {}) => {
      const cancelled = vi.fn();
      return { response: new Response(new ReadableStream({ cancel: cancelled }), { status, headers }), cancelled };
    };
    const [hop, good, bad] = [answer(302, { Location: "/b" }), answer(200), answer(500)];
    await checkHttp(config(), { fetcher: fakeFetch((url) => (url.endsWith("/b") ? good.response : hop.response)).fetcher });
    await checkHttp(config(), { fetcher: fakeFetch(() => bad.response).fetcher });
    expect(hop.cancelled, "a redirect").toHaveBeenCalledOnce();
    expect(good.cancelled, "a pass without text to look for").toHaveBeenCalledOnce();
    expect(bad.cancelled, "an unexpected status").toHaveBeenCalledOnce();
  });

  it("times out, on the request or on the body, even when the signal is ignored", async () => {
    const hang = fakeFetch(() => new Promise<Response>(() => {}));
    expect(await checkHttp(config({ timeout_seconds: 0.05 }), { fetcher: hang.fetcher })).toMatchObject({ ok: false, status: null, error: "timeout" });
    const stuck = fakeFetch(() => new Response(new ReadableStream({ pull: () => new Promise(() => {}) })));
    expect((await checkHttp(config({ timeout_seconds: 0.05, body_contains: "x" }), { fetcher: stuck.fetcher })).error).toBe("timeout");
    expect(hang.calls[0]!.init.signal!.aborted).toBe(true);
  });

  it("never throws, whatever the fetch does", async () => {
    for (const thrown of [new Error("boom"), new TypeError("bad"), "a string", undefined, null]) {
      const { fetcher } = fakeFetch(() => { throw thrown; });
      expect(await checkHttp(config(), { fetcher })).toMatchObject({ ok: false, status: null, error: "other" });
    }
    const broken = fakeFetch(() => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("Network connection lost.")) })));
    expect((await checkHttp(config({ body_contains: "x" }), { fetcher: broken.fetcher })).error).toBe("connect");
  });

  it("sorts errors by what they say, and does not guess", () => {
    expect(errorKind(new DOMException("The operation was aborted", "AbortError"))).toBe("timeout");
    expect(errorKind(new Error("DNS lookup failed."))).toBe("dns");
    // As local workerd words them (docs/cloudflare-notes.md).
    expect(errorKind(new Error("Network connection failed: failed to lookup address information: nodename nor servname provided, or not known"))).toBe("dns");
    expect(errorKind(new Error("Network connection failed: TLS handshake failed: invalid peer certificate"))).toBe("tls");
    expect(errorKind(new Error("Network connection lost."))).toBe("connect");
    expect(errorKind(new Error("internal error; reference = abc"))).toBe("other");
  });
});

describe("expected statuses", () => {
  it("reads codes, ranges and lists", () => {
    const ranges = parseStatuses("200-204, 301 ,401")!;
    for (const [status, expected] of [[199, false], [200, true], [204, true], [205, false], [301, true], [302, false], [401, true]] as const) {
      expect(statusMatches(ranges, status), String(status)).toBe(expected);
    }
    for (const text of ["", "abc", "99", "600", "299-200", "200-", "200,,201", "2xx", "200 201"]) expect(parseStatuses(text), text).toBeNull();
  });
});
