import type { Env } from "../src/env";
import type { PushPayload } from "../src/channels/webpush";
import { b64urlDecode, importEcdhKeyPair } from "../src/lib/webpush";
import { env } from "./helpers";

/*
 * The browser side of a subscription uses RFC 8291's published example receiver key, so a fake push
 * service can decrypt what Finch sent and check exactly what a lock screen would show.
 */
const UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const UA_PRIVATE = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

export const keys = { p256dh: UA_PUBLIC, auth: AUTH };
export const endpoint = (name: string) => `https://fcm.googleapis.com/fcm/send/${name}`;

const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
/** The secret part of this run's own key. */
export const privateD = jwk.d!;
export const pushEnv: Env = {
  ...env, VAPID_PRIVATE_KEY: JSON.stringify({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d }), VAPID_SUBJECT: "mailto:owner@finch.example",
};

/** Reads a push request as the browser would: the receiving side of RFC 8291, written apart from the sender. */
async function decrypt(body: Uint8Array): Promise<PushPayload> {
  const asPublic = body.slice(21, 86);
  const ua = await importEcdhKeyPair(b64urlDecode(UA_PUBLIC), b64urlDecode(UA_PRIVATE));
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, ua.privateKey, 256));
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) => {
    const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
  };
  const text = (s: string) => new TextEncoder().encode(s);
  const salt = body.slice(0, 16);
  const ikm = await hkdf(b64urlDecode(AUTH), ecdh, new Uint8Array([...text("WebPush: info\0"), ...b64urlDecode(UA_PUBLIC), ...asPublic]), 32);
  const cek = await hkdf(salt, ikm, text("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, text("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, aes, body.slice(86)));
  return JSON.parse(new TextDecoder().decode(plain.slice(0, -1))) as PushPayload;
}

export interface Pushed {
  /** The last part of the endpoint. */
  device: string;
  headers: Headers;
  payload: PushPayload;
}

/** A push service that answers `statuses[device]`, 201 unless given, and remembers what it was sent, decrypted. */
export function fakePushService(statuses: Record<string, number | Error> = {}) {
  const pushed: Pushed[] = [];
  const fetcher = (async (request: Request) => {
    const device = new URL(request.url).pathname.split("/").at(-1)!;
    pushed.push({ device, headers: request.headers, payload: await decrypt(new Uint8Array(await request.arrayBuffer())) });
    const answer = statuses[device] ?? 201;
    if (answer instanceof Error) throw answer;
    return new Response("what a push service says", { status: answer });
  }) as unknown as typeof fetch;
  return { fetcher, pushed, statuses };
}
