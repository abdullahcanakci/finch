import { useId, useState } from "react";
import { duration } from "../lib/format";
import { FieldShell } from "./Field";

const UNITS = [
  { seconds: 86_400, label: "days" },
  { seconds: 3600, label: "hours" },
  { seconds: 60, label: "minutes" },
  { seconds: 1, label: "seconds" },
];

const unitOf = (seconds: number) => UNITS.find((unit) => seconds >= unit.seconds && seconds % unit.seconds === 0) ?? UNITS[2]!;

/**
 * A length of time: a few usual ones, and any other as a number and a unit. The value is in seconds, or null
 * while the number is not one. A value that is not among the presets shows as custom, so nothing stored is lost.
 */
export function DurationField({
  label,
  value,
  onChange,
  presets,
  zero,
  hint,
  error,
}: {
  label: string;
  value: number | null;
  onChange: (seconds: number | null) => void;
  presets: number[];
  /** What a preset of 0 is called. */
  zero?: string;
  hint?: string;
  error?: string | null;
}) {
  const [custom, setCustom] = useState(value === null || !presets.includes(value));
  const [unit, setUnit] = useState(() => unitOf(value ?? 60).seconds);
  const [amount, setAmount] = useState(() => (value === null ? "" : String(value / unitOf(value).seconds)));
  const amountId = useId();

  const change = (nextAmount: string, nextUnit: number) => {
    setAmount(nextAmount);
    setUnit(nextUnit);
    const count = Number(nextAmount);
    onChange(nextAmount.trim() === "" || !Number.isInteger(count) || count < 0 ? null : count * nextUnit);
  };

  return (
    <FieldShell label={label} hint={hint} error={error}>
      {({ id, describedBy, invalid }) => (
        <>
          <select
            id={id}
            className="control"
            aria-describedby={describedBy}
            value={custom ? "custom" : String(value)}
            onChange={(event) => {
              if (event.target.value !== "custom") {
                setCustom(false);
                return onChange(Number(event.target.value));
              }
              const from = value ?? presets[0]!;
              setCustom(true);
              setUnit(unitOf(from).seconds);
              setAmount(String(from / unitOf(from).seconds));
            }}
          >
            {presets.map((preset) => (
              <option key={preset} value={preset}>
                {preset === 0 && zero ? zero : duration(preset)}
              </option>
            ))}
            <option value="custom">Custom</option>
          </select>
          {custom && (
            <div className="duration-custom">
              <input
                id={amountId}
                className="control"
                type="number"
                inputMode="numeric"
                min={0}
                aria-label={`${label}, number`}
                aria-invalid={invalid || undefined}
                aria-describedby={describedBy}
                value={amount}
                onChange={(event) => change(event.target.value, unit)}
              />
              <select className="control" aria-label={`${label}, unit`} value={unit} onChange={(event) => change(amount, Number(event.target.value))}>
                {UNITS.map((each) => (
                  <option key={each.seconds} value={each.seconds}>
                    {each.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </>
      )}
    </FieldShell>
  );
}
