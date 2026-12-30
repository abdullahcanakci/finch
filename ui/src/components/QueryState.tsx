import { errorText } from "../lib/errors";
import { Banner } from "./Banner";
import { Button } from "./Button";

/** What a screen shows when its data did not come, with a way to ask again. */
export function LoadError({ what, error, retry, busy }: { what: string; error: unknown; retry: () => void; busy?: boolean }) {
  return (
    <Banner
      title={`${what} could not be loaded`}
      actions={
        <Button small onClick={retry} busy={busy}>
          Try again
        </Button>
      }
    >
      {errorText(error)}
    </Banner>
  );
}
