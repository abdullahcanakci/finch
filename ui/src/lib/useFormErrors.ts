import { type RefObject, useEffect, useRef, useState } from "react";
import { ApiRequestError } from "../api/client";

export type FieldErrors<Field extends string> = Partial<Record<Field, string>>;

/** The errors under a form's fields. New ones move the focus to the first field that has one. */
export function useFormErrors<Field extends string>(): {
  errors: FieldErrors<Field>;
  show: (errors: FieldErrors<Field>) => void;
  clear: (fields: string[]) => void;
  formRef: RefObject<HTMLFormElement | null>;
} {
  const [errors, setErrors] = useState<FieldErrors<Field>>({});
  const [round, setRound] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (round > 0) formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [round]);
  return {
    errors,
    formRef,
    show: (next) => {
      setErrors(next);
      setRound((count) => count + 1);
    },
    clear: (fields) =>
      setErrors((now) =>
        fields.some((field) => field in now) ? (Object.fromEntries(Object.entries(now).filter(([field]) => !fields.includes(field))) as FieldErrors<Field>) : now,
      ),
  };
}

/**
 * A refused form: the API says what is wrong in a sentence, not which field it is about. `about` knows how the
 * sentences begin. null when none fits; the error then goes to the top or the end of the form.
 */
export function errorsOf<Field extends string>(error: unknown, about: [RegExp, Field][]): FieldErrors<Field> | null {
  if (!(error instanceof ApiRequestError) || (error.status !== 400 && error.status !== 409)) return null;
  const field = about.find(([pattern]) => pattern.test(error.message))?.[1];
  return field === undefined ? null : ({ [field]: error.message } as FieldErrors<Field>);
}
