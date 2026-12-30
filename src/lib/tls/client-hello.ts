// No imports: scripts/capture-tls-fixtures.mjs loads this file directly in Node.

/**
 * Only suites that make the server send a certificate. The key exchange never happens, so weak ones
 * cost nothing here and let old servers answer.
 */
const CIPHER_SUITES = [
  0xc02b, // ECDHE_ECDSA_AES_128_GCM_SHA256
  0xc02f, // ECDHE_RSA_AES_128_GCM_SHA256
  0xc02c, // ECDHE_ECDSA_AES_256_GCM_SHA384
  0xc030, // ECDHE_RSA_AES_256_GCM_SHA384
  0xcca9, // ECDHE_ECDSA_CHACHA20_POLY1305
  0xcca8, // ECDHE_RSA_CHACHA20_POLY1305
  0xc009, // ECDHE_ECDSA_AES_128_CBC_SHA
  0xc013, // ECDHE_RSA_AES_128_CBC_SHA
  0xc00a, // ECDHE_ECDSA_AES_256_CBC_SHA
  0xc014, // ECDHE_RSA_AES_256_CBC_SHA
  0x009e, // DHE_RSA_AES_128_GCM_SHA256
  0x009f, // DHE_RSA_AES_256_GCM_SHA384
  0x009c, // RSA_AES_128_GCM_SHA256
  0x009d, // RSA_AES_256_GCM_SHA384
  0x002f, // RSA_AES_128_CBC_SHA
  0x0035, // RSA_AES_256_CBC_SHA
];

const GROUPS = [
  0x001d, // x25519
  0x0017, // secp256r1
  0x0018, // secp384r1
  0x0019, // secp521r1
];

const SIGNATURE_ALGORITHMS = [
  0x0403, 0x0503, 0x0603, // ECDSA with P-256, P-384, P-521
  0x0807, // Ed25519
  0x0804, 0x0805, 0x0806, // RSA-PSS, rsaEncryption keys
  0x0401, 0x0501, 0x0601, // RSA PKCS#1 with SHA-256, SHA-384, SHA-512
  0x0203, 0x0201, // SHA-1, for old servers
];

const u8 = (n: number) => [n & 0xff];
const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u24 = (n: number) => [(n >> 16) & 0xff, ...u16(n)];

/** The bytes, preceded by their length. */
const sized = (length: (n: number) => number[], bytes: number[]) => [...length(bytes.length), ...bytes];
const extension = (type: number, body: number[]) => [...u16(type), ...sized(u16, body)];

/**
 * A TLS 1.2 ClientHello in one record. It has no supported_versions extension, so a server cannot
 * choose TLS 1.3, where the certificate is encrypted. `serverName` must already be ASCII; null
 * leaves SNI out.
 */
export function buildClientHello(serverName: string | null, random = crypto.getRandomValues(new Uint8Array(32))): Uint8Array {
  const sni = serverName === null ? [] : extension(0x0000, sized(u16, [0, ...sized(u16, [...new TextEncoder().encode(serverName)])]));
  const extensions = [
    ...sni,
    ...extension(0x000a, sized(u16, GROUPS.flatMap(u16))), // supported_groups
    ...extension(0x000b, sized(u8, [0])), // ec_point_formats: uncompressed
    ...extension(0x000d, sized(u16, SIGNATURE_ALGORITHMS.flatMap(u16))), // signature_algorithms
    ...extension(0x0017, []), // extended_master_secret, which strict servers insist on
    ...extension(0xff01, [0]), // renegotiation_info, likewise
  ];
  const body = [
    ...u16(0x0303),
    ...random,
    ...sized(u8, []), // no session to resume
    ...sized(u16, CIPHER_SUITES.flatMap(u16)),
    ...sized(u8, [0]), // no compression
    ...sized(u16, extensions),
  ];
  // The record says TLS 1.0, as clients do for a first message; the version offered is in the body.
  return new Uint8Array([22, ...u16(0x0301), ...sized(u16, [1, ...sized(u24, body)])]);
}
