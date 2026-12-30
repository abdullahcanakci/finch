import { type ReactNode, useId } from "react";
import type { MonitorType, Project } from "../../api/types";
import { useAlertRules } from "../../api/hooks";
import { DurationField } from "../../components/DurationField";
import { Advanced, Checkbox, SelectField, TextField } from "../../components/Field";
import { Section } from "../../components/Section";
import { Segmented } from "../../components/Segmented";
import { duration, list } from "../../lib/format";
import { TYPE_LABEL } from "../../lib/labels";
import { type Errors, type FormState, isHttps, WARNING_PRESETS } from "./form";

interface FieldsProps {
  form: FormState;
  set: (change: Partial<FormState>) => void;
  errors: Errors;
}

const TYPES = (Object.keys(TYPE_LABEL) as MonitorType[]).map((value) => ({ value, label: TYPE_LABEL[value] }));

/** The usual choices, and the stored one when it is another. */
const withStored = (usual: number[], stored: number) => (usual.includes(stored) ? usual : [...usual, stored].sort((a, b) => a - b));

/** The fields of New and Edit. Only New may choose the type. `children` go before the status page. */
export function MonitorFields({ form, set, errors, projects, onType, children }: FieldsProps & { projects: Project[] | undefined; onType?: (type: MonitorType) => void; children?: ReactNode }) {
  const Fields = { http: HttpFields, callback: CallbackFields, certificate: CertificateFields }[form.type];
  return (
    <>
      <Section title="What to watch">
        <div className="card card-pad form-card">
          {onType && <Segmented label="Monitor type" options={TYPES} value={form.type} onChange={onType} />}
          <div className="form-pair">
            <TextField label="Name" value={form.name} onChange={(event) => set({ name: event.target.value })} error={errors.name} maxLength={100} autoComplete="off" />
            <SelectField label="Project" value={form.project_id} onChange={(event) => set({ project_id: event.target.value })} disabled={!projects}>
              {!projects && <option value={form.project_id}>Loading</option>}
              {projects?.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </SelectField>
          </div>
          <Fields form={form} set={set} errors={errors} />
        </div>
      </Section>
      {children}
      <Section title="Status page">
        <div className="card card-pad form-card">
          <Checkbox label="Show on this project's status page" checked={form.is_public} onChange={(event) => set({ is_public: event.target.checked })} />
          {form.is_public && (
            <TextField label="Name visitors see" value={form.public_name} onChange={(event) => set({ public_name: event.target.value })} error={errors.public_name} maxLength={100} autoComplete="off" />
          )}
        </div>
      </Section>
    </>
  );
}

function HttpFields({ form, set, errors }: FieldsProps) {
  const https = isHttps(form.url);
  const head = form.method === "HEAD";
  const reason = useId();
  return (
    <>
      <TextField label="URL" mono type="url" inputMode="url" value={form.url} onChange={(event) => set({ url: event.target.value })} error={errors.url} autoComplete="off" autoCapitalize="none" spellCheck={false} />
      <div className="form-pair">
        <SelectField label="Method" value={form.method} onChange={(event) => set({ method: event.target.value })}>
          {["GET", "HEAD", "POST"].map((method) => (
            <option key={method}>{method}</option>
          ))}
        </SelectField>
        <SelectField label="Check every" value={form.http_interval} onChange={(event) => set({ http_interval: Number(event.target.value) })}>
          {withStored([60, 300, 900, 3600], form.http_interval).map((seconds) => (
            <option key={seconds} value={seconds}>
              {duration(seconds)}
            </option>
          ))}
        </SelectField>
      </div>
      <div className="form-pair">
        <TextField label="Expect status" mono value={form.expected_status} onChange={(event) => set({ expected_status: event.target.value })} error={errors.expected_status} autoComplete="off" spellCheck={false} />
        <TextField
          label="Body contains"
          mono
          hint={head ? "A HEAD answer has no body" : "Optional"}
          disabled={head}
          value={head ? "" : form.body_contains}
          onChange={(event) => set({ body_contains: event.target.value })}
          error={errors.body_contains}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <div>
        <Checkbox
          label="Also warn before this site's certificate expires"
          checked={form.watch_certificate && https}
          disabled={!https}
          aria-invalid={!!errors.watch_certificate || undefined}
          aria-describedby={https ? undefined : reason}
          onChange={(event) => set({ watch_certificate: event.target.checked })}
        />
        {!https && (
          <p id={reason} className="field-hint">
            Only an https:// address has a certificate
          </p>
        )}
        {errors.watch_certificate && <p className="field-error">{errors.watch_certificate}</p>}
      </div>
      <Advanced>
        <div className="form-pair">
          <SelectField label="Timeout" value={form.timeout_seconds} onChange={(event) => set({ timeout_seconds: Number(event.target.value) })}>
            {withStored([5, 10, 20, 30], form.timeout_seconds).map((seconds) => (
              <option key={seconds} value={seconds}>
                {duration(seconds)}
              </option>
            ))}
          </SelectField>
          <SelectField label="Open an incident after" value={form.failure_threshold} onChange={(event) => set({ failure_threshold: Number(event.target.value) })}>
            {withStored([1, 2, 3, 5], form.failure_threshold).map((count) => (
              <option key={count} value={count}>
                {count === 1 ? "1 failed check" : `${count} failed checks`}
              </option>
            ))}
          </SelectField>
        </div>
      </Advanced>
    </>
  );
}

function CallbackFields({ form, set, errors }: FieldsProps) {
  const grace = (
    <DurationField
      label="Grace"
      hint="How late a ping may be"
      presets={[0, 300, 1800, 3600]}
      zero="None"
      value={form.grace_seconds}
      onChange={(grace_seconds) => set({ grace_seconds })}
      error={errors.grace_seconds}
    />
  );
  return (
    <>
      <Segmented
        label="Schedule"
        options={[
          { value: "interval", label: "Every so often" },
          { value: "cron", label: "Cron expression" },
        ]}
        value={form.schedule}
        onChange={(schedule) => set({ schedule })}
      />
      <div className="form-pair">
        {form.schedule === "interval" ? (
          <DurationField
            label="Expect a ping every"
            presets={[900, 3600, 86_400, 604_800]}
            value={form.callback_interval}
            onChange={(callback_interval) => set({ callback_interval })}
            error={errors.callback_interval}
          />
        ) : (
          <TextField
            label="Expect a ping by cron"
            mono
            placeholder="0 2 * * *"
            hint="Minute, hour, day, month, weekday. In UTC"
            value={form.cron}
            onChange={(event) => set({ cron: event.target.value })}
            error={errors.cron}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        )}
        {grace}
      </div>
    </>
  );
}

const daysText = (days: number[]) => `${list(days)} ${days.length === 1 && days[0] === 1 ? "day" : "days"} before expiry`;

function CertificateFields({ form, set, errors }: FieldsProps) {
  const rules = useAlertRules();
  return (
    <>
      <TextField label="Host" mono hint="Checked once a day on port 443" placeholder="www.site.example" value={form.host} onChange={(event) => set({ host: event.target.value })} error={errors.host} autoComplete="off" autoCapitalize="none" spellCheck={false} />
      <SelectField label="Warn" value={form.warning_days} onChange={(event) => set({ warning_days: event.target.value })}>
        <option value="">{rules.data ? `As in the alert rules: ${daysText(rules.data.certificate_days)}` : "As in the alert rules"}</option>
        {WARNING_PRESETS.map((days) => (
          <option key={days} value={days}>
            {daysText(days.split(",").map(Number))}
          </option>
        ))}
        <option value="custom">Other days</option>
      </SelectField>
      {form.warning_days === "custom" && (
        <TextField label="Days before expiry" mono placeholder="21, 7, 1" value={form.custom_days} onChange={(event) => set({ custom_days: event.target.value })} error={errors.custom_days} inputMode="numeric" autoComplete="off" />
      )}
    </>
  );
}
