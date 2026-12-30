import { Button } from "../../components/Button";
import { Row } from "../../components/Row";
import { type Status, StatusChip } from "../../components/StatusChip";
import { useToast } from "../../components/Toast";
import { type DeviceState, type useThisDevice } from "./useThisDevice";

type Device = ReturnType<typeof useThisDevice>;

const TEXT: Record<DeviceState, { chip: Status; label?: string; detail: string; note?: string }> = {
  loading: { chip: "pending", label: "Looking", detail: "Asking the browser" },
  server: { chip: "setup", detail: "Web push is not set up yet", note: "The Worker has no key for web push. The README says how to make one." },
  home_screen: { chip: "off", detail: "Add Finch to the Home Screen first", note: "On iPhone and iPad: tap Share, then Add to Home Screen, open Finch from there, and turn this on." },
  unsupported: { chip: "off", detail: "This browser has no web push" },
  blocked: { chip: "off", label: "Blocked", detail: "Notifications are blocked", note: "Allow notifications for this site in the browser's or the phone's settings, then reload this page." },
  no_worker: { chip: "off", detail: "The service worker did not start", note: "Reload the page. If that does not help, sign in again." },
  off: { chip: "off", detail: "Not getting notifications" },
  channel_off: { chip: "off", detail: "Web push is turned off", note: "Turning it on sends alerts to your other devices again too." },
  on: { chip: "on", detail: "Gets a notification for every alert" },
};

/** The row for the browser one is looking at. Belongs in a CardList. */
export function ThisDeviceRow({ device }: { device: Device }) {
  const notify = useToast();
  const { chip, label, detail } = TEXT[device.state];
  const { state, busy } = device;
  const turn = async (on: boolean) => {
    if (await (on ? device.turnOn() : device.turnOff())) notify(on ? "Notifications are on for this device" : "Notifications are off for this device");
  };
  return (
    <Row
      lead={<StatusChip status={chip} label={label} />}
      name="This device"
      detail={detail}
      prose
      action={
        state === "on" ? (
          <Button small busy={busy} onClick={() => void turn(false)}>
            Turn off
          </Button>
        ) : state === "off" || state === "channel_off" ? (
          <Button small busy={busy} onClick={() => void turn(true)}>
            Turn on
          </Button>
        ) : undefined
      }
    />
  );
}

/** What to do about it, below the card, where it may take more than a line. */
export function ThisDeviceNote({ device }: { device: Device }) {
  const { note } = TEXT[device.state];
  return (
    <>
      {note !== undefined && <p className="section-note">{note}</p>}
      {device.problem !== null && (
        <p className="field-error" role="alert">
          {device.problem}
        </p>
      )}
    </>
  );
}
