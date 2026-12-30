import { CopyButton } from "../../components/CopyButton";

/**
 * A new key, the one time it can be shown. It lives in the state of the page that asked for it and nowhere
 * else, so leaving that page is the end of it. Never put it into a link, a toast, an example or storage.
 */
export function KeyBox({ value }: { value: string }) {
  return (
    <div className="card card-pad key-box">
      <p className="strong">Copy the key now. It will not be shown again.</p>
      <div className="key-row">
        <code className="mono" data-testid="key">
          {value}
        </code>
        <CopyButton text={value} what="Key" />
      </div>
      <p className="muted small">Finch keeps only a hash of it. If it is lost, rotate the key to get a new one.</p>
    </div>
  );
}
