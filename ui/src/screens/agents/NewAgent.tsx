import { useCreateAgent, useProjects } from "../../api/hooks";
import { ButtonLink } from "../../components/Button";
import { Section } from "../../components/Section";
import { PageHeader } from "../../shell/PageHeader";
import { AgentForm } from "./AgentForm";
import { Example, exampleSlug } from "./Example";
import { KeyBox } from "./KeyBox";
import { EMPTY_SCOPE, scopeText } from "./permissions";

const BACK = { to: "/agents", label: "Agents" };

export function NewAgent() {
  const create = useCreateAgent();
  const projects = useProjects();
  if (create.data) {
    const { agent, key } = create.data;
    return (
      <>
        <PageHeader title={`${agent.name} is ready`} subtitle={`${scopeText(agent)}.`} back={BACK} />
        <Section title="Its key">
          <KeyBox value={key} />
        </Section>
        <Section title="From a script">
          <Example slug={exampleSlug(projects.data ?? [], agent)} />
          <p className="section-note">An MCP client takes the same key, as Authorization: Bearer, at {window.location.origin}/mcp.</p>
        </Section>
        <div className="form-actions">
          <div>
            <ButtonLink variant="filled" to={BACK.to}>
              Done
            </ButtonLink>
          </div>
        </div>
      </>
    );
  }
  return (
    <>
      <PageHeader title="New agent" subtitle="With a key, for a script or an agent without a browser." back={BACK} />
      <AgentForm initial={{ name: "", scope: EMPTY_SCOPE }} submitLabel="Create agent" failed="The agent was not created" back={BACK.to} save={create} />
    </>
  );
}
