import { useCheckNow } from "../../api/hooks";
import { Button } from "../../components/Button";
import { useToast } from "../../components/Toast";
import { errorText } from "../../lib/errors";
import { millis } from "../../lib/format";
import { resultText } from "../../lib/labels";

/** Checks at once. The outcome counts like any other check. */
export function CheckNowButton({ id }: { id: string }) {
  const check = useCheckNow(id);
  const notify = useToast();
  return (
    <Button
      small
      busy={check.isPending}
      onClick={() =>
        check.mutate(undefined, {
          onSuccess: ({ check: result }) => {
            if (!result) return notify("Certificate checked");
            const took = result.duration_ms === null ? "" : ` in ${millis(result.duration_ms)}`;
            notify(`${resultText(result)}${took}`, result.ok ? "info" : "error");
          },
          onError: (error) => notify(errorText(error), "error"),
        })
      }
    >
      Check now
    </Button>
  );
}
