import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChannelView } from "../src/api/types";
import { shortDate, time } from "../src/lib/format";
import { alert, at, channel, DAY, HOUR, http, mockApi, refuse, renderApp, type RouteTable, rowsOf } from "./utils";

const MIN = 60_000;
const heading = (name: string) => screen.findByRole("heading", { level: 1, name });
const section = (name: string) => screen.getByRole("region", { name });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

const email = { ...channel, id: "c1", kind: "email", config: { to: "ops@site.example", from: "finch@site.example" } } as ChannelView;
const push = { ...channel, id: "c2", kind: "webpush" } as ChannelView;
const channels = (list: ChannelView[], kinds: unknown[] = []) => ({ body: { channels: list, kinds } });

describe("alerts", () => {
  it("shows the channels with their state, and says what is missing", async () => {
    mockApi({
      "GET /channels": channels([{ ...email, last_sent_at: at(-13 * MIN) }, { ...push, available: false, missing: ["VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] }, { ...email, id: "c3", enabled: false }]),
      "GET /push": { body: { available: false, missing: ["VAPID_PRIVATE_KEY"], public_key: null, devices: [] } },
    });
    renderApp("/alerts");
    await screen.findByText("Web push is not set up yet");
    expect(rowsOf(section("Channels"))).toEqual([
      ["On", "Email", "ops@site.example", time(at(-13 * MIN)), "last sent"],
      ["Not set up", "Web push", "The Worker is missing VAPID_PRIVATE_KEY and VAPID_SUBJECT", "Never", "last sent"],
      ["Off", "Email", "ops@site.example", "Never", "last sent"],
      ["Not set up", "This device", "Web push is not set up yet", "", ""],
    ]);
  });

  it("says each rule in a line, with its timings", async () => {
    mockApi();
    renderApp("/alerts");
    await screen.findByText("Monitor down");
    expect(rowsOf(section("Rules")).map(([, name, detail]) => [name, detail])).toEqual([
      ["Monitor down", "At once, then every 30 min until acknowledged"],
      ["Callback late", "At once, then every 1 h until acknowledged"],
      ["Recovered", "Once, when it is up or on time again"],
      ["Certificate expiring", "14, 7 and 1 days before, and when it has expired"],
      ["Flapping", "One alert for 3 incidents in 1 h, one when it settles"],
    ]);
  });

  it("logs what was sent, what waits, what failed and why, and what was skipped", async () => {
    mockApi({
      "GET /monitors(\\?.*)?": { body: { monitors: [http()] } },
      "GET /alerts.*": {
        body: { alerts: [
          alert(),
          alert({ id: "a2", channel: { id: "c2", kind: "webpush" }, status: "failed", sent_at: null, error: "No device took it", step: 2 }),
          alert({ id: "a3", event: "late", status: "pending", sent_at: null }),
          alert({ id: "a4", event: "late", status: "pending", sent_at: null, error: "Cloudflare refused the sender" }),
          alert({ id: "a6", event: "recovered" }),
          alert({ id: "a5", monitor_id: "gone", event: "certificate", step: 7, status: "skipped", sent_at: null }),
        ] },
      },
    });
    renderApp("/alerts");
    await screen.findAllByText("Down: api.site.example");
    const moment = time(at(-13 * MIN));
    expect(rowsOf(section("Recent alerts"))).toEqual([
      ["Sent", "Down: api.site.example", "Email", moment, "first alert"],
      ["Not sent", "Down: api.site.example", "Web push: No device took it", moment, "reminder 2"],
      ["Sending", "Late: api.site.example", "Email", moment, "first alert"],
      ["Retrying", "Late: api.site.example", "Email: Cloudflare refused the sender", moment, "first alert"],
      ["Sent", "Recovered: api.site.example", "Email", moment, ""],
      ["Skipped", "Certificate expiring", "Email", moment, "7 days left"],
    ]);
    expect(within(section("Recent alerts")).getAllByRole("link")[0]!.getAttribute("href")).toBe("/admin/monitors/m1");
  });

  it("shows ten of them and the rest on request, and says when there is none", async () => {
    mockApi({ "GET /alerts.*": { body: { alerts: Array.from({ length: 12 }, (_, i) => alert({ id: `a${i}` })) } } });
    const { unmount } = renderApp("/alerts");
    fireEvent.click(await screen.findByRole("button", { name: "2 earlier" }));
    expect(within(screen.getByRole("list", { name: "Earlier alerts" })).getAllByRole("listitem")).toHaveLength(2);
    unmount();
    mockApi();
    renderApp("/alerts");
    expect(await screen.findByText("Nothing has been sent yet")).toBeTruthy();
  });
});

describe("the rules", () => {
  it("send only what changed, and show the API's refusal under its field", async () => {
    let answer: ReturnType<typeof refuse> | undefined = refuse(400, "Each of certificate_days is a whole number from 1 to 90");
    const { sent } = mockApi({ "PATCH /alert-rules": () => answer ?? { body: { rules: {} } } });
    renderApp("/alerts/rules");
    await heading("Edit rules");
    await screen.findByLabelText("Days before expiry");
    type("Days before expiry", "x");
    fireEvent.click(button("Save changes"));
    expect(screen.getByText("Whole numbers with commas, e.g. 14, 7, 1")).toBeTruthy();
    expect(sent("PATCH")).toHaveLength(0);
    type("Days before expiry", "400, 7");
    fireEvent.click(button("Save changes"));
    expect(await screen.findByText("Each of the days is a whole number from 1 to 90")).toBeTruthy();
    expect(screen.getByLabelText("Days before expiry").getAttribute("aria-invalid")).toBe("true");
    answer = undefined;
    type("Days before expiry", "30, 7");
    fireEvent.click(within(section("Callback late")).getByRole("checkbox", { name: "Send reminders" }));
    fireEvent.click(button("Save changes"));
    await heading("Alerts");
    expect(sent("PATCH").at(-1)!.body).toEqual({ certificate_days: [30, 7], late_repeat_minutes: null });
  });
});

describe("a channel", () => {
  it("is added as email, with the API's word under the address it is about", async () => {
    let list = [push];
    let answer: ReturnType<typeof refuse> | undefined = refuse(400, "The sender (from) is an email address");
    const { sent } = mockApi({
      "GET /channels": () => channels(list, [{ kind: "email", available: false, missing: ["EMAIL"], single: false }]),
      "POST /channels": () => {
        if (answer) return answer;
        list = [push, { ...email, id: "c9", available: false, missing: ["EMAIL"] }];
        return { status: 201, body: { channel: list[1] } };
      },
    });
    renderApp("/alerts/channels/new");
    expect(await screen.findByText("The Worker is missing EMAIL", { exact: false })).toBeTruthy();
    fireEvent.click(button("Add email"));
    expect(screen.getByText("Who should get the alerts?")).toBeTruthy();
    type("Send to", "ops@site.example");
    type("Send from", "finch");
    fireEvent.click(button("Add email"));
    expect(await screen.findByText("The sender (from) is an email address")).toBeTruthy();
    answer = undefined;
    type("Send from", "finch@site.example");
    fireEvent.click(button("Add email"));
    await heading("Email");
    expect(screen.getByText("The Worker is missing EMAIL", { exact: false })).toBeTruthy();
    expect(sent("POST").at(-1)!.body).toEqual({ kind: "email", config: { to: "ops@site.example", from: "finch@site.example" } });
  });

  it("sends a test and says how it went", async () => {
    let answer: { status?: number; body?: unknown } = { body: { sent: true, error: null } };
    mockApi({ "POST /channels/c1/test": () => answer });
    renderApp("/alerts/channels/c1");
    await heading("Email");
    fireEvent.click(button("Send test"));
    expect(await screen.findByText("Test sent")).toBeTruthy();
    answer = { body: { sent: false, error: "Cloudflare refused the sender" } };
    fireEvent.click(button("Send test"));
    expect(await screen.findByText("Cloudflare refused the sender")).toBeTruthy();
    expect(screen.queryByText("Test sent")).toBeNull();
    answer = refuse(409, "This channel is not set up", "channel_unavailable");
    fireEvent.click(button("Send test"));
    expect(await screen.findByText("This channel is not set up", { exact: false })).toBeTruthy();
  });

  it("is turned off, and deleted after a question", async () => {
    let list = [email, push];
    const { sent } = mockApi({
      "GET /channels": () => channels(list),
      "PATCH /channels/c1": ({ body }) => {
        list = [{ ...email, ...(body as object) }, push];
        return { body: { channel: list[0] } };
      },
      "DELETE /channels/c1": () => {
        list = [push];
        return { status: 204 };
      },
    });
    renderApp("/alerts/channels/c1");
    await heading("Email");
    fireEvent.click(button("Turn off"));
    await screen.findByText("Turned off");
    expect(sent("PATCH")).toMatchObject([{ body: { enabled: false } }]);
    fireEvent.click(button("Delete channel"));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Stop alerts to ops@site.example?" })).getByRole("button", { name: "Delete channel" }));
    await heading("Alerts");
    await waitFor(() => expect(rowsOf(section("Channels")).map(([, name]) => name)).toEqual(["Web push", "This device"]));
  });

  it("for web push lists the devices, and removes one", async () => {
    const device = { endpoint: "https://push.example/1", created_at: at(-9 * DAY), last_success_at: null, last_error: null, failure_count: 0 };
    let devices = [
      { ...device, id: "d1", label: "Safari on iPhone", last_success_at: at(-2 * HOUR) },
      { ...device, id: "d2", label: "Chrome on Android", last_error: "The push service answered 500" },
      { ...device, id: "d3", label: "" },
    ];
    const routes: RouteTable = {
      "GET /push": () => ({ body: { available: true, missing: [], public_key: "k", devices } }),
      "DELETE /push/subscriptions/d2": () => {
        devices = devices.filter(({ id }) => id !== "d2");
        return { status: 204 };
      },
    };
    mockApi(routes);
    renderApp("/alerts/channels/c2");
    await heading("Web push");
    await screen.findByText("Safari on iPhone");
    // The channel has no time of its own, but a device was reached.
    expect(document.querySelector(".page-titles p")!.textContent).toBe(`Last sent ${time(at(-2 * HOUR))}.`);
    expect(rowsOf(section("Other devices")).map(([, name, detail]) => [name, detail])).toEqual([
      ["Safari on iPhone", `Last reached ${time(at(-2 * HOUR))}`],
      ["Chrome on Android", "Last try failed: The push service answered 500"],
      ["Unnamed device", `Added ${shortDate(at(-9 * DAY))}, not reached yet`],
    ]);
    expect(screen.queryByRole("button", { name: "Delete channel" })).toBeNull();
    fireEvent.click(button("Remove Chrome on Android"));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove device" }));
    await waitFor(() => expect(within(section("Other devices")).getAllByRole("listitem")).toHaveLength(2));
  });
});
