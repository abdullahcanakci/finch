import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import type { AlertRules } from "../../api/types";
import { useAlertRules, useUpdateAlertRules } from "../../api/hooks";
import { Banner } from "../../components/Banner";
import { Button, ButtonLink } from "../../components/Button";
import { Checkbox, TextField } from "../../components/Field";
import { LoadError } from "../../components/QueryState";
import { Section } from "../../components/Section";
import { SkeletonRows } from "../../components/Spinner";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { errorsOf, type FieldErrors, useFormErrors } from "../../lib/useFormErrors";
import { PageHeader } from "../../shell/PageHeader";

const BACK = { to: "/alerts", label: "Alerts" };

export function EditRules() {
  const rules = useAlertRules();
  return (
    <>
      <PageHeader title="Edit rules" subtitle="For every project. The events are fixed; their timings are yours." back={BACK} />
      {rules.data ? (
        <RulesForm rules={rules.data} />
      ) : rules.isError ? (
        <LoadError what="The rules" error={rules.error} retry={() => void rules.refetch()} busy={rules.isFetching} />
      ) : (
        <SkeletonRows rows={5} label="Loading the rules" />
      )}
    </>
  );
}

type Field = keyof AlertRules;
type Repeat = "down_repeat_minutes" | "late_repeat_minutes";
/** As typed. A repeat that is off keeps its number, for when it is turned on again. */
type FormState = Record<Field, string> & { down_on: boolean; late_on: boolean };

const formOf = (rules: AlertRules): FormState => ({
  down_repeat_minutes: String(rules.down_repeat_minutes ?? 30),
  late_repeat_minutes: String(rules.late_repeat_minutes ?? 60),
  down_on: rules.down_repeat_minutes !== null,
  late_on: rules.late_repeat_minutes !== null,
  certificate_days: rules.certificate_days.join(", "),
  flap_incidents: String(rules.flap_incidents),
  flap_window_minutes: String(rules.flap_window_minutes),
  flap_quiet_minutes: String(rules.flap_quiet_minutes),
});

/** NaN for what is not a number; the API has the limits and says them. */
const number = (text: string): number => (text.trim() === "" ? Number.NaN : Number(text));

const rulesOf = (form: FormState): AlertRules => ({
  down_repeat_minutes: form.down_on ? number(form.down_repeat_minutes) : null,
  late_repeat_minutes: form.late_on ? number(form.late_repeat_minutes) : null,
  certificate_days: form.certificate_days.split(/[\s,]+/).filter(Boolean).map(Number),
  flap_incidents: number(form.flap_incidents),
  flap_window_minutes: number(form.flap_window_minutes),
  flap_quiet_minutes: number(form.flap_quiet_minutes),
});

function validate(rules: AlertRules): FieldErrors<Field> {
  const errors: FieldErrors<Field> = {};
  for (const [field, value] of Object.entries(rules) as [Field, number | number[] | null][]) {
    if (value === null) continue;
    if (Array.isArray(value) ? value.length === 0 || !value.every(Number.isInteger) : !Number.isInteger(value)) {
      errors[field] = field === "certificate_days" ? "Whole numbers with commas, e.g. 14, 7, 1" : "A whole number";
    }
  }
  return errors;
}

const ABOUT: [RegExp, Field][] = (["down_repeat_minutes", "late_repeat_minutes", "certificate_days", "flap_incidents", "flap_window_minutes", "flap_quiet_minutes"] as const).map(
  (field) => [new RegExp(`^(Each of )?${field}\\b`), field],
);

/** The API names the field; here it has its label. */
const worded = (errors: FieldErrors<Field> | null): FieldErrors<Field> =>
  Object.fromEntries(Object.entries(errors ?? {}).map(([field, message]) => [field, message.replace(field, field === "certificate_days" ? "the days" : "This").replace(/^the/, "The")]));

function RulesForm({ rules }: { rules: AlertRules }) {
  const [before] = useState(rules);
  const [form, setForm] = useState(() => formOf(rules));
  const { errors, show, clear, formRef } = useFormErrors<Field>();
  const update = useUpdateAlertRules();
  const navigate = useNavigate();
  const notify = useToast();

  const set = (change: Partial<FormState>, field: Field) => {
    setForm((now) => ({ ...now, ...change }));
    clear([field]);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    const after = rulesOf(form);
    const found = validate(after);
    show(found);
    if (Object.keys(found).length > 0) return update.reset();
    const changes = Object.fromEntries(Object.entries(after).filter(([field, value]) => JSON.stringify(value) !== JSON.stringify(before[field as Field])));
    if (Object.keys(changes).length === 0) return void navigate(BACK.to);
    update.mutate(changes, {
      onSuccess: () => {
        notify("Rules saved", "leaving");
        void navigate(BACK.to);
      },
      onError: (error) => show(worded(errorsOf(error, ABOUT))),
    });
  };

  const input = (field: Field, label: string, hint?: string, disabled = false) => (
    <TextField label={label} hint={hint} inputMode="numeric" autoComplete="off" value={form[field]} disabled={disabled} onChange={(event) => set({ [field]: event.target.value }, field)} error={errors[field]} />
  );
  const repeat = (field: Repeat, on: "down_on" | "late_on", hint: string) => (
    <div className="card card-pad form-card">
      <Checkbox label="Send reminders" checked={form[on]} onChange={(event) => set({ [on]: event.target.checked }, field)} />
      {input(field, "Minutes between reminders", hint, !form[on])}
    </div>
  );

  return (
    <form ref={formRef} className="form" onSubmit={submit} noValidate>
      <Section title="Monitor down">{repeat("down_repeat_minutes", "down_on", "Until it is acknowledged or recovers")}</Section>
      <Section title="Callback late">{repeat("late_repeat_minutes", "late_on", "Until it is acknowledged or the job calls")}</Section>
      <Section title="Certificate expiring">
        <div className="card card-pad form-card">{input("certificate_days", "Days before expiry", "One alert at each, and one when it has expired. A certificate monitor can have its own")}</div>
      </Section>
      <Section title="Flapping">
        <div className="card card-pad form-card">
          <p className="muted">A monitor that keeps going down and coming back sends one alert, not one each time.</p>
          <div className="form-pair">
            {input("flap_incidents", "Incidents that make it flapping")}
            {input("flap_window_minutes", "Within, minutes")}
          </div>
          {input("flap_quiet_minutes", "Settled after, minutes", "This long without a new incident")}
        </div>
      </Section>
      {update.isError && errorsOf(update.error, ABOUT) === null && <Banner title="The rules were not saved">{errorText(update.error)}</Banner>}
      <div className="form-actions">
        <div>
          <Button type="submit" variant="filled" busy={update.isPending}>
            Save changes
          </Button>
          <ButtonLink variant="text" to={BACK.to}>
            Cancel
          </ButtonLink>
        </div>
      </div>
    </form>
  );
}
