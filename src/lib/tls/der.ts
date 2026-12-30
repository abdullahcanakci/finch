import { malformed } from "./errors";

/** One DER element. `body` is a view into the bytes it was read from. */
export interface Der {
  tag: number;
  body: Uint8Array;
}

export const TAG = {
  boolean: 0x01,
  integer: 0x02,
  octetString: 0x04,
  oid: 0x06,
  utf8String: 0x0c,
  printableString: 0x13,
  teletexString: 0x14,
  ia5String: 0x16,
  utcTime: 0x17,
  generalizedTime: 0x18,
  bmpString: 0x1e,
  sequence: 0x30,
  set: 0x31,
} as const;

/** The elements laid end to end in `bytes`. Every length is checked against what is there. */
export function readAll(bytes: Uint8Array): Der[] {
  const elements: Der[] = [];
  for (let at = 0; at < bytes.length; ) {
    const tag = bytes[at]!;
    if ((tag & 0x1f) === 0x1f) throw malformed("DER tag too large");
    let length = bytes[at + 1];
    if (length === undefined) throw malformed("DER element cut short");
    let start = at + 2;
    if (length >= 0x80) {
      const size = length & 0x7f;
      // 0 is BER's indefinite length, which DER forbids. Three bytes already say 16 MB.
      if (size === 0 || size > 3 || start + size > bytes.length) throw malformed("Bad DER length");
      length = 0;
      for (const byte of bytes.subarray(start, start + size)) length = length * 256 + byte;
      start += size;
    }
    if (start + length > bytes.length) throw malformed("DER element runs past its container");
    elements.push({ tag, body: bytes.subarray(start, start + length) });
    at = start + length;
  }
  return elements;
}

/** The body of an element that must be there and have this tag. */
export function expectTag(element: Der | undefined, tag: number, what: string): Uint8Array {
  if (element?.tag !== tag) throw malformed(`Certificate has no valid ${what}`);
  return element.body;
}

/** Dotted text of an object identifier. Only used to compare, so odd ones need not be exact. */
export function oidText(body: Uint8Array): string {
  const parts: number[] = [];
  let value = 0;
  for (const byte of body) {
    value = value * 128 + (byte & 0x7f);
    if (byte & 0x80) continue;
    if (parts.length === 0) {
      const first = Math.min(2, Math.floor(value / 40));
      parts.push(first, value - first * 40);
    } else parts.push(value);
    value = 0;
  }
  return parts.join(".");
}

/** Text of a string element, or null for a type certificates do not use in names. */
export function stringText({ tag, body }: Der): string | null {
  switch (tag) {
    case TAG.utf8String:
      return new TextDecoder().decode(body);
    case TAG.printableString:
    case TAG.teletexString:
    case TAG.ia5String:
      return Array.from(body, (byte) => String.fromCharCode(byte)).join("");
    case TAG.bmpString: {
      if (body.length % 2) throw malformed("BMPString of odd length");
      const units = Array.from({ length: body.length / 2 }, (_, i) => (body[2 * i]! << 8) | body[2 * i + 1]!);
      return units.map((unit) => String.fromCharCode(unit)).join("");
    }
    default:
      return null;
  }
}

/** ISO time of a UTCTime or GeneralizedTime in the one form RFC 5280 allows for each. */
export function timeText(element: Der | undefined): string {
  const text = element && Array.from(element.body.subarray(0, 20), (byte) => String.fromCharCode(byte)).join("");
  const utc = element?.tag === TAG.utcTime && /^\d{12}Z$/.test(text!);
  const generalized = element?.tag === TAG.generalizedTime && /^\d{14}Z$/.test(text!);
  if (!utc && !generalized) throw malformed("Certificate has no valid time");
  // Two-digit years: 50 to 99 are 19xx.
  const full = generalized ? text! : `${text! >= "50" ? "19" : "20"}${text}`;
  const iso = full.replace(/^(....)(..)(..)(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6.000Z");
  const date = new Date(iso);
  // Date rolls 30 February over into March.
  if (Number.isNaN(date.getTime()) || date.toISOString() !== iso) throw malformed("Certificate has an impossible time");
  return iso;
}
