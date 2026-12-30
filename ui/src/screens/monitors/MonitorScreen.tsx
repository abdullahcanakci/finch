import { useParams } from "react-router";
import type { MonitorDetail } from "../../api/types";
import { useMonitor, usePauseMonitor } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { LoadError } from "../../components/QueryState";
import { SkeletonRows } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { useNow } from "../../lib/hooks";
import { PageHeader } from "../../shell/PageHeader";
import { CallbackDetail } from "./CallbackDetail";
import { CertificateDetail } from "./CertificateDetail";
import { stateSentence } from "./describe";
import { HttpDetail } from "./HttpDetail";

const BACK = { to: "/", label: "Monitors" };

/** One monitor. Keyed by its id, so that nothing typed or opened on one page shows up on the next. */
export function MonitorScreen() {
  const { id = "" } = useParams();
  return <Loaded key={id} id={id} />;
}

function Loaded({ id }: { id: string }) {
  const monitor = useMonitor(id);
  if (monitor.data) return <Detail monitor={monitor.data} stale={monitor.isError ? monitor.error : null} />;
  if (monitor.isError) return <MonitorMissing error={monitor.error} retry={() => void monitor.refetch()} busy={monitor.isFetching} />;
  return (
    <>
      <PageHeader title="Monitor" subtitle="Loading" back={BACK} />
      <SkeletonRows rows={4} label="Loading the monitor" />
    </>
  );
}

/** Also what Edit shows. */
export function MonitorMissing({ error, retry, busy }: { error: unknown; retry: () => void; busy: boolean }) {
  if (isNotFound(error)) return <PageHeader title="Monitor not found" subtitle="It may have been deleted." back={BACK} />;
  return (
    <>
      <PageHeader title="Monitor" back={BACK} />
      <LoadError what="The monitor" error={error} retry={retry} busy={busy} />
    </>
  );
}

function Detail({ monitor, stale }: { monitor: MonitorDetail; stale: unknown }) {
  const now = useNow();
  const notify = useToast();
  const pause = usePauseMonitor(monitor.id);
  const paused = monitor.state === "paused";
  const toggle = () =>
    pause.mutate(!paused, {
      onSuccess: () => notify(paused ? "Resumed" : "Paused"),
      onError: (error) => notify(errorText(error), "error"),
    });
  return (
    <>
      <PageHeader
        title={monitor.name}
        subtitle={stateSentence(monitor, now)}
        back={BACK}
        actions={
          <span className="stacked-actions row-actions">
            <Button onClick={toggle} busy={pause.isPending}>
              {paused ? "Resume" : "Pause"}
            </Button>
            <ButtonLink variant="filled" to={`/monitors/${monitor.id}/edit`}>
              Edit
            </ButtonLink>
          </span>
        }
      />
      {stale !== null && (
        <Banner tone="warning" title="This page is not up to date">
          {errorText(stale)}
        </Banner>
      )}
      {monitor.type === "http" && <HttpDetail monitor={monitor} now={now} />}
      {monitor.type === "callback" && <CallbackDetail monitor={monitor} now={now} />}
      {monitor.type === "certificate" && <CertificateDetail monitor={monitor} now={now} />}
    </>
  );
}
