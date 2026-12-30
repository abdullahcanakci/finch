import { type FormEvent, useState } from "react";
import { useNavigate, useParams } from "react-router";
import type { ChannelView, PushDevice } from "../../api/types";
import { useChannels, useCreateChannel, useDeleteChannel, usePushStatus, useRemoveDevice, useTestChannel, useUpdateChannel } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { EmptyState } from "../../components/EmptyState";
import { TextField } from "../../components/Field";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { StatusChip } from "../../components/StatusChip";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { dateTime, shortDate } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { errorsOf, type FieldErrors, useFormErrors } from "../../lib/useFormErrors";
import { PageHeader } from "../../shell/PageHeader";
import { addressOf, channelName, channelStatus, missingText } from "./channels";
import { ThisDeviceNote, ThisDeviceRow } from "./ThisDevice";
import { useThisDevice } from "./useThisDevice";

const BACK = { to: "/alerts", label: "Alerts" };

export function ChannelScreen() {
  const { id = "" } = useParams();
  const channels = useChannels();
  const channel = channels.data?.channels.find((one) => one.id === id);
  if (channel) return <Detail key={id} channel={channel} />;
  if (channels.data) return <PageHeader title="Channel not found" subtitle="It may have been deleted." back={BACK} />;
  return (
    <>
      <PageHeader title="Channel" back={BACK} />
      {channels.isError ? (
        <LoadError what="The channel" error={channels.error} retry={() => void channels.refetch()} busy={channels.isFetching} />
      ) : (
        <SkeletonRows rows={2} label="Loading the channel" />
      )}
    </>
  );
}

function Detail({ channel }: { channel: ChannelView }) {
  const now = useNow();
  const test = useTestChannel(channel.id);
  const push = usePushStatus(channel.kind === "webpush");
  // A device can have been reached before this channel was made.
  const reached = channel.kind === "webpush" ? (push.data?.devices ?? []).map((device) => device.last_success_at) : [];
  const last = [channel.last_sent_at, ...reached].filter((at) => typeof at === "string").sort().at(-1);
  const sent = last === undefined ? (channel.kind === "webpush" ? "Nothing has arrived yet." : "Nothing sent yet.") : `Last sent ${dateTime(last, now)}.`;
  return (
    <>
      <PageHeader
        title={channelName(channel.kind)}
        subtitle={sent}
        back={BACK}
        actions={
          <Button busy={test.isPending} onClick={() => test.mutate()}>
            Send test
          </Button>
        }
      />
      {!channel.available && (
        <Banner tone="warning" title="Not set up">
          {missingText(channel)}. Nothing goes out here until whoever deploys Finch adds it.
        </Banner>
      )}
      <div role="status" className="test-result">
        {test.data?.sent && (
          <Banner tone="info" title="Test sent">
            {test.data.error === null ? "It should arrive in a moment." : `Not everywhere: ${test.data.error}`}
          </Banner>
        )}
        {test.data?.sent === false && <Banner title="The test was not sent">{test.data.error}</Banner>}
        {test.isError && <Banner title="The test was not sent">{errorText(test.error)}</Banner>}
      </div>
      <OnOff channel={channel} />
      {channel.kind === "webpush" ? <Devices /> : <EmailSettings channel={channel} />}
    </>
  );
}

function OnOff({ channel }: { channel: ChannelView }) {
  const update = useUpdateChannel(channel.id);
  const notify = useToast();
  const { enabled, available } = channel;
  return (
    <Section title="Sending">
      <CardList>
        <Row
          lead={<StatusChip status={channelStatus(channel)} />}
          name={!enabled ? "Turned off" : available ? "Alerts go out here" : "Turned on"}
          detail={!enabled ? "What is still news goes out when it is back on" : available ? "For every project that uses it" : "Waits until it is set up"}
          prose
          action={
            <Button
              small
              busy={update.isPending}
              onClick={() =>
                update.mutate({ enabled: !enabled }, {
                  onSuccess: () => notify(enabled ? "Channel turned off" : "Channel turned on"),
                  onError: (error) => notify(errorText(error), "error"),
                })
              }
            >
              {enabled ? "Turn off" : "Turn on"}
            </Button>
          }
        />
      </CardList>
    </Section>
  );
}

// ---- Email

interface Addresses {
  to: string;
  from: string;
}
const ABOUT: [RegExp, keyof Addresses][] = [
  [/^The recipient\b/, "to"],
  [/^The sender\b/, "from"],
];

function useAddresses(initial: Addresses) {
  const [form, setForm] = useState(initial);
  const { errors, show, clear, formRef } = useFormErrors<keyof Addresses>();
  const value = { to: form.to.trim(), from: form.from.trim() };
  /** Whether both are there; the API judges the rest. */
  const check = (): boolean => {
    const found: FieldErrors<keyof Addresses> = { ...(value.to ? {} : { to: "Who should get the alerts?" }), ...(value.from ? {} : { from: "Which address do they come from?" }) };
    show(found);
    return Object.keys(found).length === 0;
  };
  const field = (name: keyof Addresses, label: string, hint: string, placeholder: string) => (
    <TextField
      label={label}
      hint={hint}
      type="email"
      placeholder={placeholder}
      value={form[name]}
      error={errors[name]}
      autoComplete="off"
      onChange={(event) => {
        setForm((now) => ({ ...now, [name]: event.target.value }));
        clear([name]);
      }}
    />
  );
  return {
    value,
    check,
    formRef,
    refuse: (error: unknown) => show(errorsOf(error, ABOUT) ?? {}),
    fields: (
      <div className="card card-pad form-card">
        {field("to", "Send to", "One address", "you@site.example")}
        {field("from", "Send from", "On a domain set up for Cloudflare Email Sending. A test shows whether it is", "finch@site.example")}
      </div>
    ),
  };
}

export function NewEmail() {
  const { value, check, formRef, refuse, fields } = useAddresses({ to: "", from: "" });
  const channels = useChannels();
  const create = useCreateChannel();
  const navigate = useNavigate();
  const notify = useToast();
  const kind = channels.data?.kinds.find((one) => one.kind === "email");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (create.isPending || !check()) return;
    create.mutate({ kind: "email", config: value }, {
      onSuccess: (channel) => {
        notify("Email added", "leaving");
        void navigate(`/alerts/channels/${channel.id}`);
      },
      onError: refuse,
    });
  };
  return (
    <>
      <PageHeader title="Add email" subtitle="Alerts by email, through Cloudflare Email Sending." back={BACK} />
      {kind?.available === false && (
        <Banner tone="warning" title="Email is not set up">
          {missingText(kind)}. You can add the address now; nothing goes out until that is there.
        </Banner>
      )}
      <form ref={formRef} className="form" onSubmit={submit} noValidate>
        {fields}
        {create.isError && errorsOf(create.error, ABOUT) === null && <Banner title="The channel was not added">{errorText(create.error)}</Banner>}
        <div className="form-actions">
          <div>
            <Button type="submit" variant="filled" busy={create.isPending}>
              Add email
            </Button>
            <ButtonLink variant="text" to={BACK.to}>
              Cancel
            </ButtonLink>
          </div>
        </div>
      </form>
    </>
  );
}

function EmailSettings({ channel }: { channel: ChannelView }) {
  const { value, check, formRef, refuse, fields } = useAddresses({ to: addressOf(channel) ?? "", from: typeof channel.config.from === "string" ? channel.config.from : "" });
  const update = useUpdateChannel(channel.id);
  const notify = useToast();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending || !check()) return;
    update.mutate({ config: value }, { onSuccess: () => notify("Changes saved"), onError: refuse });
  };
  return (
    <form ref={formRef} className="form" onSubmit={submit} noValidate>
      <Section title="Addresses">{fields}</Section>
      {update.isError && errorsOf(update.error, ABOUT) === null && <Banner title="The changes were not saved">{errorText(update.error)}</Banner>}
      <div className="form-actions">
        <div>
          <Button type="submit" variant="filled" busy={update.isPending}>
            Save changes
          </Button>
        </div>
        <DeleteButton channel={channel} />
      </div>
    </form>
  );
}

function DeleteButton({ channel }: { channel: ChannelView }) {
  const [asking, setAsking] = useState(false);
  const remove = useDeleteChannel(channel.id);
  const navigate = useNavigate();
  const notify = useToast();
  return (
    <>
      <Button variant="danger-outlined" onClick={() => setAsking(true)}>
        Delete channel
      </Button>
      {asking && (
        <ConfirmDialog
          danger
          title={`Stop alerts to ${addressOf(channel) ?? "this channel"}?`}
          confirmLabel="Delete channel"
          busy={remove.isPending}
          error={remove.isError ? errorText(remove.error) : null}
          onCancel={() => setAsking(false)}
          onConfirm={async () => {
            await remove.mutateAsync();
            notify("Channel deleted", "leaving");
            void navigate(BACK.to);
          }}
        >
          Its part of the alert log goes with it. A project that chose only this channel is left without one. To stop it for a while, turn it off instead.
        </ConfirmDialog>
      )}
    </>
  );
}

// ---- Web push

function Devices() {
  const push = usePushStatus();
  const device = useThisDevice();
  const now = useNow();
  const [removing, setRemoving] = useState<PushDevice | null>(null);
  const remove = useRemoveDevice();
  const notify = useToast();
  const nameOf = (one: PushDevice) => one.label || "Unnamed device";
  const others = push.data?.devices.filter(({ id }) => id !== device.device?.id) ?? [];
  return (
    <>
      <Section title="This device">
        <CardList>
          <ThisDeviceRow device={device} />
        </CardList>
        <ThisDeviceNote device={device} />
      </Section>
      <Section title="Other devices">
        {push.isError && !push.data ? (
          <LoadError what="The devices" error={push.error} retry={() => void push.refetch()} busy={push.isFetching} />
        ) : !push.data ? (
          <SkeletonRows rows={1} label="Loading devices" />
        ) : others.length === 0 ? (
          <EmptyState title="No other device">Open Finch there and turn it on, to get alerts on it too.</EmptyState>
        ) : (
          <CardList>
            {others.map((one) => (
              <Row
                key={one.id}
                name={nameOf(one)}
                detail={one.last_error ? `Last try failed: ${one.last_error}` : one.last_success_at ? `Last reached ${dateTime(one.last_success_at, now)}` : `Added ${shortDate(one.created_at, now)}, not reached yet`}
                prose
                action={
                  <Button small aria-label={`Remove ${nameOf(one)}`} onClick={() => setRemoving(one)}>
                    Remove
                  </Button>
                }
              />
            ))}
          </CardList>
        )}
        <p className="section-note">A device goes on getting alerts after its sign-in has ended, until it is turned off or removed here.</p>
      </Section>
      {removing && (
        <ConfirmDialog
          danger
          title={`Remove ${nameOf(removing)}?`}
          confirmLabel="Remove device"
          busy={remove.isPending}
          error={remove.isError ? errorText(remove.error) : null}
          onCancel={() => {
            remove.reset();
            setRemoving(null);
          }}
          onConfirm={async () => {
            await remove.mutateAsync(removing.id);
            setRemoving(null);
            notify("Device removed");
          }}
        >
          It stops getting alerts. It can be turned on again from the device itself.
        </ConfirmDialog>
      )}
    </>
  );
}
