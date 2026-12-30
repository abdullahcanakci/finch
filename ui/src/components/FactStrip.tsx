import type { ReactNode } from "react";

export interface Fact {
  value: ReactNode;
  label: string;
}

/** Three figures in a row. A dash stands for one that is not known yet. */
export function FactStrip({ facts }: { facts: Fact[] }) {
  return (
    <dl className="card facts">
      {facts.map(({ value, label }) => (
        <div key={label} className="fact">
          <dt>{label}</dt>
          <dd>{value ?? "–"}</dd>
        </div>
      ))}
    </dl>
  );
}
