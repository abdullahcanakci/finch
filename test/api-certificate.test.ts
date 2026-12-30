import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as certificate from "../src/checks/certificate";
import type { MonitorDetailResponse, MonitorResponse } from "../src/api/types";
import { json } from "./api-helpers";
import { wipe } from "./helpers";

// A route cannot be given another network, so the look itself is replaced; what comes before and after is real.
const looked: string[] = [];
const expires_at = "2027-06-01T12:34:56.000Z";
beforeEach(async () => {
  await wipe();
  vi.spyOn(certificate, "checkCertificate").mockImplementation(async ({ host }) => {
    looked.push(host);
    return { state: "read", starts_at: "2027-03-01T00:00:00.000Z", expires_at, issuer: "CA", names: [host] };
  });
});
afterEach(() => void vi.restoreAllMocks());

const MONITORS = "/admin/api/monitors";

it("the panel's own requests have a new, changed or resumed certificate read in the background", async () => {
  const { status, body: { monitor } } = await json<MonitorResponse>(MONITORS, { method: "POST", body: { type: "certificate", name: "Cert", host: "www.site.example" } });
  expect([status, monitor.certificate]).toEqual([201, null]);
  const path = `${MONITORS}/${monitor.id}`;
  const read = async () => (await json<MonitorDetailResponse>(path)).body.monitor.certificate;
  expect(await read()).toMatchObject({ expires_at });

  await json(path, { method: "PATCH", body: { host: "new.site.example" } });
  expect(await read()).toMatchObject({ expires_at });

  // Pointed elsewhere while paused, it is read when it is resumed and not before.
  await json(`${path}/pause`, { method: "POST" });
  await json(path, { method: "PATCH", body: { host: "third.site.example" } });
  expect(await read()).toBeNull();
  await json(`${path}/resume`, { method: "POST" });
  expect(await read()).toMatchObject({ expires_at });
  expect(looked).toEqual(["www.site.example", "new.site.example", "third.site.example"]);
});
