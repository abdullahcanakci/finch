import { generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { call, json, OWNER_EMAIL, ORIGIN, token } from "./api-helpers";
import { env } from "./helpers";

async function expectUnauthorized(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe("unauthorized");
}

describe("Access", () => {
  it("lets a valid token in as the owner it names", async () => {
    const { status, body } = await json("/admin/api/health", { auth: await token({ email: "someone@finch.example" }) });
    expect(status).toBe(200);
    expect(body.email).toBe("someone@finch.example");
  });

  it("refuses a request without a token", async () => {
    await expectUnauthorized(await call("/admin/api/health", { auth: false }));
  });

  it("refuses a wrong audience, a wrong issuer, an expired token, a token without email, and a foreign key", async () => {
    const other = await generateKeyPair("RS256");
    const tokens = {
      audience: await token({ aud: "another-application" }),
      issuer: await token({ iss: "https://another-team.cloudflareaccess.example" }),
      expired: await token({ expiresIn: Math.floor(Date.now() / 1000) - 60 }),
      email: await token({ email: null }),
      key: await token({ key: other.privateKey }),
      garbage: "not-a-jwt",
    };
    for (const auth of Object.values(tokens)) {
      await expectUnauthorized(await call("/admin/api/health", { auth }));
      const page = await call("/admin/", { auth });
      expect(page.status).toBe(401);
      expect(await page.text()).toContain("Sign in through Cloudflare Access");
    }
  });

  it("does not take the token from a bearer header", async () => {
    await expectUnauthorized(await call("/admin/api/health", { auth: false, headers: { Authorization: `Bearer ${await token()}` } }));
  });

  it("refuses everything when Access is not configured and no dev owner is set", async () => {
    const bare: Env = { ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: undefined };
    await expectUnauthorized(await call("/admin/api/health", { env: bare, origin: "http://localhost:8787" }));
  });

  it("refuses everything when only half of Access is configured, a token for another app of the team included", async () => {
    const { accessEnv } = await import("./api-helpers");
    for (const missing of [{ ACCESS_AUD: undefined }, { ACCESS_AUD: "" }, { ACCESS_TEAM_DOMAIN: undefined }]) {
      const half: Env = { ...accessEnv, ...missing, DEV_OWNER_EMAIL: undefined };
      for (const auth of [await token({ aud: "another-app" }), await token()]) await expectUnauthorized(await call("/admin/api/health", { env: half, auth }));
    }
  });

  it("lets DEV_OWNER_EMAIL in on localhost only, when Access is not configured", async () => {
    const dev: Env = { ...env, ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined, DEV_OWNER_EMAIL: "dev@finch.example" };
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787"]) {
      const { status, body } = await json("/admin/api/health", { env: dev, origin, auth: false });
      expect(status).toBe(200);
      expect(body.email).toBe("dev@finch.example");
    }
    await expectUnauthorized(await call("/admin/api/health", { env: dev, auth: false }));
    for (const origin of ["http://localhost.evil.example", "http://127.0.0.1.evil.example"]) await expectUnauthorized(await call("/admin/api/health", { env: dev, origin, auth: false }));
  });

  it("ignores DEV_OWNER_EMAIL once Access is configured", async () => {
    const { accessEnv } = await import("./api-helpers");
    const both: Env = { ...accessEnv, DEV_OWNER_EMAIL: "dev@finch.example" };
    await expectUnauthorized(await call("/admin/api/health", { env: both, origin: "http://localhost:8787", auth: false }));
  });

  it("refuses a cross-site write and a body that is not JSON, even with a valid token", async () => {
    const crossSite = await json("/admin/api/health", { method: "POST", body: {}, headers: { Origin: "https://attacker.example" } });
    expect(crossSite.status).toBe(403);
    expect(crossSite.body.error.code).toBe("cross_origin");
    const form = await call("/admin/api/health", { method: "POST", rawBody: "a=1", headers: { Origin: ORIGIN, "Content-Type": "text/plain" } });
    expect(form.status).toBe(415);
    // From this origin it gets through to the router, which has no such route.
    expect((await call("/admin/api/health", { method: "POST", body: {}, headers: { Origin: ORIGIN } })).status).toBe(404);
  });

  it("names the owner from the token used by default", async () => {
    expect((await json("/admin/api/health")).body.email).toBe(OWNER_EMAIL);
  });
});
