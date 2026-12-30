import type { Monitor } from "../../api/types";
import { useEndDeployment, useStartDeployment } from "../../api/hooks";
import { DeploymentActive, DeploymentStart } from "../../components/DeploymentMode";
import { More, Section } from "../../components/Section";

/**
 * Deployment mode while it is on: for a while, failures open no incident and send no alert. A project can
 * be in it as a whole; that window shows here too, and ending it ends it for the project. Nothing shows
 * while it is off.
 */
export function DeploymentSection({ monitor, now }: { monitor: Monitor; now: number }) {
  const { deployment } = monitor;
  const end = useEndDeployment();
  if (monitor.state === "paused" || !deployment) return null;
  const whole = deployment.scope === "project";
  return (
    <Section title="Deployment mode">
      <DeploymentActive
        until={deployment.until}
        now={now}
        of={whole ? "the whole project" : "this monitor"}
        end={end}
        target={{ scope: deployment.scope, id: whole ? monitor.project_id : monitor.id }}
        endLabel={whole ? "End for project" : undefined}
      />
    </Section>
  );
}

/** The way into deployment mode while it is off: one quiet line at the foot of the screen, which opens the form. */
export function DeploymentStarter({ monitor }: { monitor: Monitor }) {
  const start = useStartDeployment(monitor.id);
  // Nothing about a certificate changes in a deployment, so there is no reason to start one there.
  if (monitor.state === "paused" || monitor.deployment || monitor.type === "certificate") return null;
  return (
    <More label="Deployment mode">
      <DeploymentStart start={start}>Failures open no incident and send no alert while it lasts.</DeploymentStart>
    </More>
  );
}
