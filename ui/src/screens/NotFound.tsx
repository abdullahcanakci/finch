import { PageHeader } from "../shell/PageHeader";

export function NotFound() {
  return <PageHeader title="Not found" subtitle="This address does not match a screen in Finch." back={{ to: "/", label: "Monitors" }} />;
}
