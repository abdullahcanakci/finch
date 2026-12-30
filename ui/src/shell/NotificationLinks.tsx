import { useEffect } from "react";
import { useNavigate } from "react-router";
import { notificationRoute } from "../lib/pwa";

/** Goes to the page a tapped notification asks for, in the window that is open already (public/sw.js). */
export function NotificationLinks() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const worker = navigator.serviceWorker;
    const listen = (event: MessageEvent<unknown>) => {
      const message = event.data as { type?: unknown; path?: unknown } | null;
      const route = message?.type === "finch:navigate" ? notificationRoute(message.path) : null;
      if (route !== null) void navigate(route);
    };
    worker.addEventListener("message", listen);
    return () => worker.removeEventListener("message", listen);
  }, [navigate]);
  return null;
}
