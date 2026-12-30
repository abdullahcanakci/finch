/** A small busy indicator. Decorative: the surrounding control or region announces the state. */
export function Spinner({ size = 16 }: { size?: number }) {
  return <span className="spinner" aria-hidden="true" style={{ width: size, height: size }} />;
}

/** Grey rows while a list loads, as tall as the real ones so nothing jumps. */
export function SkeletonRows({ rows = 3, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div role="status" className="card">
      <span className="visually-hidden">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="row row-no-lead" aria-hidden="true">
          <span className="row-main">
            <span className="skeleton-line" style={{ width: "40%" }} />
            <span className="skeleton-line" style={{ width: "65%" }} />
          </span>
        </div>
      ))}
    </div>
  );
}
