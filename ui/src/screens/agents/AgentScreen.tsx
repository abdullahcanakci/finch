import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import type { AgentView } from "../../api/types";
import { useAgent, useDeleteAgent, useRevokeAgent, useRotateAgent, useUpdateAgent } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button } from "../../components/Button";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { useToast } from "../../components/Toast";
import { errorText, isNotFound } from "../../lib/errors";
import { dateTime, shortDate, when } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { PageHeader } from "../../shell/PageHeader";
import { AgentForm } from "./AgentForm";
import { agentStatus, kindText } from "./Agents";
import { KeyBox } from "./KeyBox";
import { scopeOf, scopeText } from "./permissions";

const BACK = { to: "/agents", label: "Agents" };

export function AgentScreen() {
  const { id = "" } = useParams();
  const agent = useAgent(id);
  if (agent.data) return <Detail key={id} agent={agent.data} />;
  if (isNotFound(agent.error)) return <PageHeader title="Agent not found" subtitle="It may have been deleted." back={BACK} />;
  return (
    <>
      <PageHeader title="Agent" back={BACK} />
      {agent.isError ? (
        <LoadError what="The agent" error={agent.error} retry={() => void agent.refetch()} busy={agent.isFetching} />
      ) : (
        <SkeletonRows label="Loading the agent" />
      )}
    </>
  );
}

function Detail({ agent }: { agent: AgentView }) {
  const now = useNow();
  const update = useUpdateAgent(agent.id);
  const rotate = useRotateAgent(agent.id);
  const notify = useToast();
  const navigate = useNavigate();
  const revoked = agent.revoked_at !== null;
  const app = agent.client;
  return (
    <>
      <PageHeader title={agent.name} subtitle={app ? "A connected app." : "Uses a key."} back={BACK} />
      <Section title="State">
        <CardList>
          <Row
            lead={<StatusChip status={agentStatus(agent)} />}
            name={revoked ? "Can no longer use Finch" : agent.connected === false ? "Has no live connection" : "Can use Finch"}
            detail={`Added ${shortDate(agent.created_at, now)}`}
            prose
            value={agent.last_used_at === null ? "Never" : <Time at={agent.last_used_at}>{when(agent.last_used_at, now)}</Time>}
            label="last used"
          />
        </CardList>
      </Section>
      {revoked ? (
        <Banner tone="info" title={`Revoked ${dateTime(agent.revoked_at!, now)}`}>
          It can no longer do anything. It could: {scopeText(agent)}.
        </Banner>
      ) : (
        app && agent.connected === false && <Banner tone="info" title="Signed out">The app has no live connection. Connect it again from the app.</Banner>
      )}
      {app && (
        <Section title="App">
          <div className="card">
            <div className="fact-row">
              <div>
                <p className="strong">{app.name || "Unnamed app"}</p>
                <p className="muted">
                  {app.verified_domain ? `Verified as ${app.verified_domain}` : "It gave this name itself; nothing verifies it"}. Signs in through {app.redirect_host}.
                </p>
              </div>
            </div>
          </div>
        </Section>
      )}
      {!app && (
        <Section title="Key">
          {rotate.data ? <KeyBox value={rotate.data.key} /> : <KeyRow agent={agent} rotate={rotate} />}
        </Section>
      )}
      {revoked ? (
        <div className="form-actions">
          <DeleteButton agent={agent} />
        </div>
      ) : (
        <AgentForm
          initial={{ name: agent.name, scope: scopeOf(agent) }}
          submitLabel="Save changes"
          failed="The changes were not saved"
          back={BACK.to}
          save={{
            ...update,
            mutate: (body, options) =>
              update.mutate(body, {
                ...options,
                onSuccess: () => {
                  notify("Changes saved", "leaving");
                  // A key that was just rotated is still on this page; leaving would lose it.
                  if (!rotate.data) void navigate(BACK.to);
                },
              }),
          }}
          extra={
            <span className="row-actions">
              <RevokeButton agent={agent} onRevoked={rotate.reset} />
              <DeleteButton agent={agent} />
            </span>
          }
        />
      )}
    </>
  );
}

function KeyRow({ agent, rotate }: { agent: AgentView; rotate: ReturnType<typeof useRotateAgent> }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <CardList>
        <Row
          name={kindText(agent)}
          detail={agent.revoked_at === null ? "Shown once, when it was made" : "It no longer works"}
          prose
          action={
            agent.revoked_at === null ? (
              <Button small onClick={() => setAsking(true)}>
                Rotate key
              </Button>
            ) : undefined
          }
        />
      </CardList>
      {asking && (
        <ConfirmDialog
          title={`Replace the key of ${agent.name}?`}
          confirmLabel="Rotate key"
          busy={rotate.isPending}
          error={rotate.isError ? errorText(rotate.error) : null}
          onCancel={() => {
            rotate.reset();
            setAsking(false);
          }}
          onConfirm={async () => {
            await rotate.mutateAsync();
          }}
        >
          The one ending in {agent.key_hint} stops working at once. The new one is shown once.
        </ConfirmDialog>
      )}
    </>
  );
}

function RevokeButton({ agent, onRevoked }: { agent: AgentView; onRevoked: () => void }) {
  const [asking, setAsking] = useState(false);
  const revoke = useRevokeAgent(agent.id);
  const notify = useToast();
  return (
    <>
      <Button variant="danger-outlined" onClick={() => setAsking(true)}>
        Revoke
      </Button>
      {asking && (
        <ConfirmDialog
          danger
          title={`Revoke ${agent.name}?`}
          confirmLabel="Revoke"
          busy={revoke.isPending}
          error={revoke.isError ? errorText(revoke.error) : null}
          onCancel={() => {
            revoke.reset();
            setAsking(false);
          }}
          onConfirm={async () => {
            await revoke.mutateAsync();
            onRevoked();
            notify(`${agent.name} revoked`);
          }}
        >
          {agent.client ? "The app is signed out" : "Its key stops working"} at once, for good. It stays in the list, so you can see that it was there.
        </ConfirmDialog>
      )}
    </>
  );
}

function DeleteButton({ agent }: { agent: AgentView }) {
  const [asking, setAsking] = useState(false);
  const remove = useDeleteAgent(agent.id);
  const navigate = useNavigate();
  const notify = useToast();
  return (
    <>
      <Button variant="danger-outlined" onClick={() => setAsking(true)}>
        Delete agent
      </Button>
      {asking && (
        <ConfirmDialog
          danger
          title={`Delete ${agent.name}?`}
          confirmLabel="Delete agent"
          busy={remove.isPending}
          error={remove.isError ? errorText(remove.error) : null}
          onCancel={() => {
            remove.reset();
            setAsking(false);
          }}
          onConfirm={async () => {
            await remove.mutateAsync();
            notify(`${agent.name} deleted`, "leaving");
            void navigate(BACK.to);
          }}
        >
          {agent.revoked_at !== null ? "It is removed from the list." : agent.client ? "The app is signed out at once, and removed from the list." : "Its key stops working at once, and it is removed from the list."} Status updates it wrote stay, with its name.
        </ConfirmDialog>
      )}
    </>
  );
}
