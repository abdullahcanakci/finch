import { useToast } from "./Toast";
import { Button } from "./Button";

export function CopyButton({ text, what }: { text: string; what: string }) {
  const notify = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      notify(`${what} copied`);
    } catch {
      notify("The browser did not allow copying. Select the text instead.", "error");
    }
  };
  return (
    <Button small onClick={() => void copy()} aria-label={`Copy ${what}`}>
      Copy
    </Button>
  );
}
