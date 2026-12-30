// Records what real TLS servers answer to Finch's ClientHello, for test/tls-*.test.ts.
//
//   node scripts/capture-tls-fixtures.mjs
//
// For each scenario it makes throwaway certificates for *.example names, starts `openssl s_server`
// on a free localhost port, sends the ClientHello and writes the raw answer to
// test/fixtures/tls/<name>.json. The expected values beside the bytes come from Node's own X.509
// parser, not from Finch's. Keys live in a temporary directory that is removed at the end.
//
// Needs OpenSSL 3.4 or later as `openssl` on the PATH (not macOS's LibreSSL). The bytes differ on
// every run: keys and randoms are new.
import { execFileSync, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClientHello } from "../src/lib/tls/client-hello.ts";

const OUT = fileURLToPath(new URL("../test/fixtures/tls/", import.meta.url));
const RSA = ["-newkey", "rsa:2048"];
const ECDSA = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"];

const dir = mkdtempSync(join(tmpdir(), "finch-tls-"));
const file = (name) => join(dir, name);
const openssl = (args) => execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });

/** Makes <name>.pem and <name>.key: self-signed, or signed by the certificate named `ca`. */
function certificate(name, { key, subject, san, from = "20260101000000Z", to = "20270601123456Z", ca }) {
  openssl([
    "req", "-x509", "-noenc", ...key, "-keyout", file(`${name}.key`), "-out", file(`${name}.pem`),
    "-subj", subject, "-not_before", from, "-not_after", to,
    ...(san ? ["-addext", `subjectAltName=${san}`] : []),
    ...(ca ? ["-CA", file(`${ca}.pem`), "-CAkey", file(`${ca}.key`)] : []),
  ]);
}

/** Runs `openssl s_server` and returns every byte it sends in answer to one ClientHello. */
async function capture(serverName, args) {
  const server = spawn("openssl", ["s_server", "-accept", "127.0.0.1:0", ...args], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const port = await new Promise((resolve, reject) => {
      let output = "";
      const read = (data) => {
        output += data;
        const match = /ACCEPT .*:(\d+)\s/.exec(output);
        if (match) resolve(Number(match[1]));
      };
      server.stdout.on("data", read);
      server.stderr.on("data", read);
      server.once("exit", () => reject(new Error(`openssl s_server stopped:\n${output}`)));
    });
    return await new Promise((resolve, reject) => {
      const chunks = [];
      const socket = connect(port, "127.0.0.1", () => socket.write(buildClientHello(serverName)));
      socket.on("data", (chunk) => chunks.push(chunk));
      // The server either refuses and hangs up, or waits for a key exchange that never comes.
      socket.setTimeout(500, () => socket.destroy());
      socket.once("error", reject);
      socket.once("close", () => resolve(Buffer.concat(chunks)));
    });
  } finally {
    server.kill();
  }
}

function expected(name) {
  const x509 = new X509Certificate(execFileSync("openssl", ["x509", "-in", file(`${name}.pem`), "-outform", "DER"]));
  const attribute = (text, key) => text.split("\n").find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1) ?? null;
  return {
    sha256: x509.fingerprint256.replaceAll(":", "").toLowerCase(),
    notBefore: new Date(x509.validFrom).toISOString(),
    notAfter: new Date(x509.validTo).toISOString(),
    subject: { commonName: attribute(x509.subject, "CN") },
    issuer: { commonName: attribute(x509.issuer, "CN"), organization: attribute(x509.issuer, "O") },
    names: (x509.subjectAltName ?? "").split(", ").filter((entry) => entry.startsWith("DNS:")).map((entry) => entry.slice(4)),
  };
}

const serve = (name) => ["-cert", file(`${name}.pem`), "-key", file(`${name}.key`)];

try {
  certificate("ca", { key: RSA, subject: "/O=Finch Fixtures/CN=Fixture CA" });
  certificate("rsa", { key: RSA, subject: "/CN=rsa.example", san: "DNS:rsa.example,DNS:*.rsa.example,IP:192.0.2.1", ca: "ca" });
  certificate("ecdsa", { key: ECDSA, subject: "/O=Finch Fixtures/CN=ecdsa.example", san: "critical,DNS:ecdsa.example" });
  // Past 2049 a certificate must use GeneralizedTime.
  certificate("late", { key: ECDSA, subject: "/CN=late.example", from: "20491231235959Z", to: "20551231235959Z" });

  const scenarios = [
    { name: "rsa", about: "RSA leaf and its CA", host: "rsa.example", cert: "rsa", args: [...serve("rsa"), "-cert_chain", file("ca.pem"), "-tls1_2"] },
    { name: "ecdsa", about: "self-signed ECDSA, critical subjectAltName", host: "ecdsa.example", cert: "ecdsa", args: [...serve("ecdsa"), "-tls1_2"] },
    { name: "generalized-time", about: "validity from 2049 (UTCTime) to 2055 (GeneralizedTime), no subjectAltName", host: "late.example", cert: "late", args: [...serve("late"), "-tls1_2"] },
    { name: "fragmented", about: "the rsa certificates in records of 512 bytes", host: "rsa.example", cert: "rsa", args: [...serve("rsa"), "-cert_chain", file("ca.pem"), "-tls1_2", "-max_send_frag", "512"] },
    { name: "sni-warning", about: "a warning alert for an unknown name, then the certificate", host: "unknown.example", cert: "rsa", args: [...serve("rsa"), "-cert2", file("ecdsa.pem"), "-key2", file("ecdsa.key"), "-servername", "ecdsa.example", "-tls1_2"] },
    { name: "tls13-only", about: "a server that speaks only TLS 1.3", host: "rsa.example", cert: null, args: [...serve("rsa"), "-tls1_3"] },
    { name: "no-shared-cipher", about: "a TLS 1.2 server with no cipher suite in common", host: "rsa.example", cert: null, args: [...serve("rsa"), "-tls1_2", "-cipher", "ECDHE-RSA-CAMELLIA128-SHA256"] },
  ];

  mkdirSync(OUT, { recursive: true });
  for (const { name, about, host, cert, args } of scenarios) {
    const bytes = await capture(host, args);
    if (bytes.length === 0) throw new Error(`${name}: the server sent nothing`);
    const fixture = { about, bytes: bytes.toString("base64"), certificate: cert && expected(cert) };
    writeFileSync(join(OUT, `${name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`${name}: ${bytes.length} bytes`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
