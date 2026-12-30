import { Link } from "react-router";
import type { AgentView } from "../../api/types";
import { useAgents, useProjects } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { ButtonLink, NewLink } from "../../components/Button";
import { CopyButton } from "../../components/CopyButton";
import { EmptyState } from "../../components/EmptyState";
import { LoadError } from "../../components/QueryState";
import { CardList, Row } from "../../components/Row";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { type Status, StatusChip } from "../../components/StatusChip";
import { Time } from "../../components/Time";
import { errorText } from "../../lib/errors";
import { when } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { PageHeader } from "../../shell/PageHeader";
import { Example, exampleSlug } from "./Example";
import { scopeText } from "./permissions";

export const agentStatus = (agent: AgentView): Status => (agent.revoked_at !== null ? "revoked" : agent.connected === false ? "signed_out" : "active");

export const kindText = (agent: AgentView): string => (agent.kind === "oauth" ? "Connected app" : `Key ending in ${agent.key_hint}`);

export function Agents() {
  const agents = useAgents();
  const projects = useProjects();
  const now = useNow();
  const url = `${window.location.origin}/mcp`;
  return (
    <>
      <PageHeader title="Agents" subtitle="Claude, other MCP clients and scripts that use Finch." actions={<NewLink to="/agents/new">New agent</NewLink>} />
      <Section title="Connect">
        <div className="card">
          <div className="fact-row address-row">
            <div>
              <p className="strong">MCP address</p>
              <p className="mono muted">{url}</p>
            </div>
            <div className="row-actions">
              <CopyButton text={url} what="Address" />
            </div>
          </div>
          <p className="muted card-pad">
            In a Claude app, add this address as a connector and approve it on the page that opens; it then shows up below. A script or an agent without a browser needs a key instead:{" "}
            <Link to="/agents/new">make one</Link>.
          </p>
        </div>
      </Section>
      <Section title="Agents">
        {agents.isError && agents.data && (
          <Banner tone="warning" title="This list is not up to date">
            {errorText(agents.error)}
          </Banner>
        )}
        {agents.data ? (
          agents.data.length === 0 ? (
            <EmptyState title="No agents yet" action={<ButtonLink small to="/agents/new">Make a key</ButtonLink>}>
              Connect a Claude app with the address above, or make a key for a script.
            </EmptyState>
          ) : (
            <CardList>
              {[...agents.data]
                .sort((a, b) => Number(a.revoked_at !== null) - Number(b.revoked_at !== null))
                .map((agent) => (
                  <Row
                    key={agent.id}
                    to={`/agents/${agent.id}`}
                    lead={<StatusChip status={agentStatus(agent)} />}
                    name={agent.name}
                    detail={agent.revoked_at === null ? `${agent.kind === "oauth" ? "App" : "Key"}. ${scopeText(agent)}` : `Revoked ${when(agent.revoked_at, now)}. It had: ${scopeText(agent)}`}
                    muted={agent.revoked_at !== null}
                    prose
                    value={agent.last_used_at === null ? "Never" : <Time at={agent.last_used_at}>{when(agent.last_used_at, now)}</Time>}
                    label="last used"
                  />
                ))}
            </CardList>
          )
        ) : agents.isError ? (
          <LoadError what="The agents" error={agents.error} retry={() => void agents.refetch()} busy={agents.isFetching} />
        ) : (
          <SkeletonRows rows={2} label="Loading agents" />
        )}
      </Section>
      <Section title="From a script">
        <Example slug={exampleSlug(projects.data ?? [])} />
      </Section>
    </>
  );
}
