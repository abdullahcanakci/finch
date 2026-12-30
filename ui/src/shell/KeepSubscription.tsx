import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api } from "../api/client";
import { keys } from "../api/hooks";
import { activeRegistration, deviceLabel, pushSupported, rememberedEndpoint, rememberEndpoint, sameKey, subscriptionJson } from "../lib/pwa";

/** One at a time, however often it is asked for. */
let running: Promise<boolean> | null = null;

/**
 * Tells Finch of a subscription the browser replaced while nobody was signed in, when the service worker could
 * not (public/sw.js). Only one that takes the place of another this browser had registered: a device Finch does
 * not list under its last known endpoint was removed, and stays so until it is turned on by hand. Never touches
 * the channel. Answers whether it told Finch anything.
 */
async function keepSubscription(): Promise<boolean> {
  if (!pushSupported() || Notification.permission !== "granted") return false;
  const subscription = await (await activeRegistration())?.pushManager.getSubscription();
  if (!subscription) return false;
  const { endpoint } = subscription;
  const { public_key, devices } = await api.pushStatus();
  if (devices.some((device) => device.endpoint === endpoint)) {
    rememberEndpoint(endpoint);
    return false;
  }
  const old = rememberedEndpoint();
  if (old === null || old === endpoint || public_key === null || !sameKey(subscription, public_key)) return false;
  await api.subscribeDevice({ subscription: subscriptionJson(subscription), label: deviceLabel(), old_endpoint: old });
  rememberEndpoint(endpoint);
  return true;
}

export function KeepSubscription() {
  const client = useQueryClient();
  useEffect(() => {
    running ??= keepSubscription()
      .catch((error: unknown) => {
        // Tried again the next time the panel opens; until then the device shows as off.
        console.warn("Finch could not check this device's push subscription", error);
        return false;
      })
      .finally(() => (running = null));
    void running.then((told) => {
      if (told) void client.invalidateQueries({ queryKey: keys.push });
    });
  }, [client]);
  return null;
}
