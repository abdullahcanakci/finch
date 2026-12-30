import { expectTag, oidText, readAll, stringText, TAG, timeText, type Der } from "./der";

/**
 * The parts of a certificate Finch shows. Nothing here is verified: the names are whatever the
 * server sent, so treat them as untrusted text.
 */
export interface CertificateInfo {
  /** ISO times. */
  notBefore: string;
  notAfter: string;
  subject: { commonName: string | null };
  issuer: { commonName: string | null; organization: string | null };
  /** DNS names from subjectAltName. */
  names: string[];
}

const OID = { commonName: "2.5.4.3", organization: "2.5.4.10", subjectAltName: "2.5.29.17" };
const CONTEXT_0 = 0xa0; // version
const CONTEXT_3 = 0xa3; // extensions
const DNS_NAME = 0x82;

/** Reads a DER certificate. Throws a TlsError when it is not one. */
export function parseCertificate(der: Uint8Array): CertificateInfo {
  const [tbs] = readAll(expectTag(readAll(der)[0], TAG.sequence, "outer sequence"));
  const fields = readAll(expectTag(tbs, TAG.sequence, "body"));
  if (fields[0]?.tag === CONTEXT_0) fields.shift();
  const [serial, , issuer, validity, subject] = fields;
  expectTag(serial, TAG.integer, "serial number");
  const [notBefore, notAfter] = readAll(expectTag(validity, TAG.sequence, "validity"));
  const issuerName = readName(issuer, "issuer");
  return {
    notBefore: timeText(notBefore),
    notAfter: timeText(notAfter),
    subject: { commonName: readName(subject, "subject")(OID.commonName) },
    issuer: { commonName: issuerName(OID.commonName), organization: issuerName(OID.organization) },
    names: dnsNames(fields.slice(5).find((field) => field.tag === CONTEXT_3)),
  };
}

/** Looks up the first value of an attribute in a distinguished name. */
function readName(name: Der | undefined, what: string): (oid: string) => string | null {
  const values = new Map<string, string | null>();
  for (const set of readAll(expectTag(name, TAG.sequence, what))) {
    for (const attribute of readAll(expectTag(set, TAG.set, what))) {
      const [type, value] = readAll(expectTag(attribute, TAG.sequence, what));
      const oid = oidText(expectTag(type, TAG.oid, what));
      if (value && !values.has(oid)) values.set(oid, stringText(value));
    }
  }
  return (oid) => values.get(oid) ?? null;
}

function dnsNames(extensions: Der | undefined): string[] {
  if (!extensions) return [];
  for (const extension of readAll(expectTag(readAll(extensions.body)[0], TAG.sequence, "extensions"))) {
    const parts = readAll(expectTag(extension, TAG.sequence, "extension"));
    if (oidText(expectTag(parts[0], TAG.oid, "extension")) !== OID.subjectAltName) continue;
    // An optional "critical" flag sits between the name and the value.
    const value = expectTag(parts.at(-1), TAG.octetString, "subjectAltName");
    return readAll(expectTag(readAll(value)[0], TAG.sequence, "subjectAltName"))
      .filter((name) => name.tag === DNS_NAME)
      .map((name) => stringText({ tag: TAG.ia5String, body: name.body })!);
  }
  return [];
}
