import { type FormEvent, useId, useState } from "react";
import { errorText } from "../lib/errors";
import { relative, time } from "../lib/format";
import { Button } from "./Button";
import { CardList, Row } from "./Row";
import { StatusChip } from "./StatusChip";
import { useToast } from "./Toast";

/** The two faces of deployment mode, for a monitor or a whole project: it is on, or it can be started. */

interface Change<Variables> {
  mutate: (variables: Variables, options: { onSuccess: () => void; onError: (error: Error) => void }) => void;
  isPending: boolean;
}

export function DeploymentActive<Target>({
  until,
  now,
  of,
  end,
  target,
  endLabel = "End now",
}: {
  until: string;
  now: number;
  /** "the whole project" or "this monitor". */
  of: string;
  end: Change<Target>;
  target: Target;
  endLabel?: string;
}) {
  const notify = useToast();
  return (
    <CardList>
      <Row
        lead={<StatusChip status="deploying" />}
        name={`Deploying until ${time(until)}`}
        detail={`Ends ${relative(until, now)}, for ${of}`}
        prose
        action={
          <Button
            small
            busy={end.isPending}
            onClick={() => end.mutate(target, { onSuccess: () => notify("Deployment mode ended"), onError: (error) => notify(errorText(error), "error") })}
          >
            {endLabel}
          </Button>
        }
      />
    </CardList>
  );
}

export function DeploymentStart({ start, children }: { start: Change<number>; children: string }) {
  const [minutes, setMinutes] = useState("10");
  const [problem, setProblem] = useState<string | null>(null);
  const notify = useToast();
  const id = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const count = Number(minutes);
    if (!Number.isInteger(count) || count < 1 || count > 60) return setProblem("Between 1 and 60 minutes");
    setProblem(null);
    start.mutate(count, { onSuccess: () => notify(`Deploying for ${count} ${count === 1 ? "minute" : "minutes"}`), onError: (error) => setProblem(errorText(error)) });
  };
  return (
    <form className="card deploy-form" onSubmit={submit} noValidate>
      <p className="muted">{children}</p>
      <div className="deploy-form-controls">
        <input
          id={id}
          className="control"
          type="number"
          inputMode="numeric"
          min={1}
          max={60}
          value={minutes}
          onChange={(event) => setMinutes(event.target.value)}
          aria-invalid={problem !== null || undefined}
          aria-describedby={problem === null ? undefined : `${id}-error`}
        />
        <label htmlFor={id}>minutes</label>
        <Button type="submit" small busy={start.isPending}>
          Start
        </Button>
      </div>
      {problem !== null && (
        <p id={`${id}-error`} className="field-error" role="alert">
          {problem}
        </p>
      )}
    </form>
  );
}
