import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../api/client";
import { keys, useChannels, usePushStatus } from "../../api/hooks";
import type { PushDevice } from "../../api/types";
import { errorText } from "../../lib/errors";
import { activeRegistration, deviceLabel, isIos, isStandalone, keyBytes, pushSupported, rememberedEndpoint, rememberEndpoint, sameKey, subscriptionJson } from "../../lib/pwa";

export type DeviceState =
  | "loading"
  /** The Worker has no push key. */
  | "server"
  /** An iPhone or iPad, where only the installed app gets notifications. */
  | "home_screen"
  | "unsupported"
  | "blocked"
  /** The service worker did not start. */
  | "no_worker"
  | "off"
  /** The device is known, but the channel is off or gone, so nothing is sent to it. */
  | "channel_off"
  | "on";

interface Browser {
  permission: NotificationPermission;
  registration: ServiceWorkerRegistration | null;
  subscription: PushSubscription | null;
}

async function readBrowser(): Promise<Browser> {
  const registration = await activeRegistration();
  const subscription = (await registration?.pushManager.getSubscription().catch(() => null)) ?? null;
  return { permission: Notification.permission, registration, subscription };
}

/** Whether this browser gets notifications, why not, and the two changes there are. */
export function useThisDevice() {
  const status = usePushStatus();
  const channels = useChannels();
  const client = useQueryClient();
  const supported = pushSupported();
  const [browser, setBrowser] = useState<Browser | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (supported) setBrowser(await readBrowser());
  }, [supported]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const push = status.data;
  const device: PushDevice | undefined = push?.devices.find(({ endpoint }) => endpoint === browser?.subscription?.endpoint);
  const channel = channels.data?.channels.find(({ kind }) => kind === "webpush");

  const state = ((): DeviceState => {
    if (!push || !channels.data) return "loading";
    if (!push.available || push.public_key === null) return "server";
    if (isIos() && !isStandalone()) return "home_screen";
    if (!supported) return "unsupported";
    if (browser === null) return "loading";
    if (browser.permission === "denied") return "blocked";
    if (browser.registration === null) return "no_worker";
    if (!device || !browser.subscription || !sameKey(browser.subscription, push.public_key)) return "off";
    return channel?.enabled ? "on" : "channel_off";
  })();

  const change = async (work: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
      return true;
    } catch (error) {
      // A refusal at the browser's question shows as "blocked", or as still off; it is no error.
      if (!(error instanceof DOMException && error.name === "NotAllowedError")) setProblem(errorText(error));
      return false;
    } finally {
      await Promise.all([refresh(), client.invalidateQueries({ queryKey: keys.push }), client.invalidateQueries({ queryKey: keys.channels })]);
      setBusy(false);
    }
  };

  return {
    state,
    device,
    busy,
    problem,
    refresh,
    failed: status.isError && !push ? status : channels.isError && !channels.data ? channels : null,
    /** Straight from the tap: Safari asks for permission only then. So nothing slow comes before `subscribe`; leaving an old key's subscription, where permission was given already, is the one exception. */
    turnOn: () =>
      change(async () => {
        const manager = browser!.registration!.pushManager;
        const options = { userVisibleOnly: true, applicationServerKey: keyBytes(push!.public_key!) };
        const old = browser!.subscription;
        if (old && !sameKey(old, push!.public_key!)) await old.unsubscribe();
        const subscription = await manager.subscribe(options);
        // One left behind for its key, or lost, gives its place to this one.
        const before = [old?.endpoint, rememberedEndpoint()].find((endpoint) => endpoint && endpoint !== subscription.endpoint);
        await api.subscribeDevice({ subscription: subscriptionJson(subscription), label: deviceLabel(), old_endpoint: before ?? undefined });
        rememberEndpoint(subscription.endpoint);
        if (!channel) await api.createChannel({ kind: "webpush" });
        else if (!channel.enabled) await api.updateChannel(channel.id, { enabled: true });
      }),
    /** First at the server: if that fails, the device still works and still says so. */
    turnOff: () =>
      change(async () => {
        if (device) await api.removeDevice(device.id);
        rememberEndpoint(null);
        await browser?.subscription?.unsubscribe();
      }),
  };
}
