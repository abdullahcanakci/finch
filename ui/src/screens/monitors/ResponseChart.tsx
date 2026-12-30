import { type PointerEvent, useEffect, useRef, useState } from "react";
import type { HistoryPoint, MonitorHistory } from "../../api/types";
import { dateTime, duration, millis, shortDate, time } from "../../lib/format";

const HEIGHT = 200;
const [LEFT, RIGHT, TOP, BASE] = [44, 10, 20.5, 170.5];
const MIDDLE = (TOP + BASE) / 2;
/** The API starts a window at a whole step, so one of 24 hours is a little longer. */
const LONGER_THAN_A_DAY = 25 * 3_600_000;

/** The value of the upper gridline: round, and no less than half the highest point, which so fits above it. */
export function gridValue(max: number): number {
  const half = Math.max(max, 1) / 2;
  const power = 10 ** Math.floor(Math.log10(half));
  return ([1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((step) => step * power >= half) ?? 10) * power;
}

/** Stretches of neighbours. The line breaks where no check passed, and where there were no checks. */
export function lines(points: HistoryPoint[], stepSeconds: number): HistoryPoint[][] {
  const found: HistoryPoint[][] = [];
  let previous = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const at = Date.parse(point.at);
    if (point.ms !== null) {
      // One step may be empty: a check runs some seconds early or late.
      if (at - previous <= 2 * stepSeconds * 1000) found[found.length - 1]!.push(point);
      else found.push([point]);
    }
    previous = point.ms === null ? Number.NEGATIVE_INFINITY : at;
  }
  return found;
}

const failed = ({ failures, checks }: HistoryPoint) => (failures === 0 ? "" : `${failures} of ${checks} failed`);

/** One line over time, the outages behind it, and a readout for the point under the pointer. The table has the same numbers. */
export function ResponseChart({ history, words }: { history: MonitorHistory; words: string }) {
  const { points, outages, outages_total, step_seconds } = history;
  const [table, setTable] = useState(false);
  const [hovered, setHovered] = useState<string | null>(null);
  const [width, setWidth] = useState(740);
  const box = useRef<HTMLDivElement>(null);

  // Drawn at its real width, so that the labels keep their size on a phone.
  useEffect(() => {
    if (!box.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => entry && entry.contentRect.width > 0 && setWidth(entry.contentRect.width));
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [table]);

  const [from, to] = [Date.parse(history.from), Date.parse(history.to)];
  const x = (ms: number) => LEFT + ((Math.min(Math.max(ms, from), to) - from) / (to - from)) * (width - LEFT - RIGHT);
  // A point stands for the stretch that starts at `at`: it is drawn in the middle of it.
  const px = (point: HistoryPoint) => x(Date.parse(point.at) + step_seconds * 500);
  const grid = gridValue(Math.max(0, ...points.map((point) => point.ms ?? 0)));
  const y = (ms: number) => BASE - (ms / grid) * (BASE - MIDDLE);
  const point = points.find(({ at }) => at === hovered);
  const label = (ms: number) => (to - from > LONGER_THAN_A_DAY ? shortDate(new Date(ms).toISOString()) : time(new Date(ms).toISOString()));

  const onMove = (event: PointerEvent<SVGSVGElement>) => {
    const pointer = event.clientX - event.currentTarget.getBoundingClientRect().left;
    let nearest: HistoryPoint | undefined;
    for (const candidate of points) if (!nearest || Math.abs(px(candidate) - pointer) < Math.abs(px(nearest) - pointer)) nearest = candidate;
    setHovered(nearest?.at ?? null);
  };

  const summary =
    `Response time over the ${words}. ` +
    (history.median_ms === null ? "No check passed. " : `Median ${millis(history.median_ms)}. `) +
    (outages_total === 0 ? "No outage." : `${outages_total} ${outages_total === 1 ? "outage" : "outages"}.`);

  return (
    <div className="card">
      <div className="chart">
        <div className="chart-readout small">
          <span>
            {point ? (
              <>
                <strong>{point.ms === null ? "No answer in time" : millis(point.ms)}</strong> at {dateTime(point.at)}
                {failed(point) && `, ${failed(point)}`}
              </>
            ) : (
              `In milliseconds, median of each ${duration(step_seconds).replace(/^1 /, "")}`
            )}
          </span>
          <button type="button" className="link-button" aria-pressed={table} onClick={() => setTable(!table)}>
            Table
          </button>
        </div>
        {!table && (
          <div ref={box}>
            {points.length === 0 ? (
              <div className="chart-empty">No checks in this window</div>
            ) : (
              <svg role="img" aria-label={summary} viewBox={`0 0 ${width} ${HEIGHT}`} height={HEIGHT} onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHovered(null)}>
                {outages.map((outage) => {
                  const start = x(Date.parse(outage.from));
                  const end = outage.to === null ? width - RIGHT : x(Date.parse(outage.to));
                  return <rect key={outage.from} className="chart-outage" x={start} y={TOP} width={Math.max(2, end - start)} height={BASE - TOP} />;
                })}
                <path className="chart-grid" d={`M${LEFT} ${MIDDLE}H${width - RIGHT}`} />
                <path className="chart-axis" d={`M${LEFT} ${BASE}H${width - RIGHT}`} />
                <g className="chart-labels">
                  <text x={LEFT - 6} y={MIDDLE + 3.5} textAnchor="end">{grid}</text>
                  <text x={LEFT - 6} y={BASE + 3.5} textAnchor="end">0</text>
                  <text x={LEFT} y={190}>{label(from)}</text>
                  <text x={(LEFT + width - RIGHT) / 2} y={190} textAnchor="middle">{label((from + to) / 2)}</text>
                  <text x={width - RIGHT} y={190} textAnchor="end">{label(to)}</text>
                </g>
                {lines(points, step_seconds).map((line) =>
                  line.length === 1 ? (
                    <circle key={line[0]!.at} className="chart-dot" cx={px(line[0]!)} cy={y(line[0]!.ms!)} r={2} />
                  ) : (
                    <polyline key={line[0]!.at} className="chart-line" points={line.map((each) => `${px(each).toFixed(1)},${y(each.ms!).toFixed(1)}`).join(" ")} />
                  ),
                )}
                {outages.filter((outage) => outage.to === null).map((outage) => {
                  // Beside the band, or in it when there is no room on its left.
                  const start = x(Date.parse(outage.from));
                  const inside = start < LEFT + 140;
                  return (
                    <text key={outage.from} className="chart-outage-label" x={inside ? start + 6 : start - 6} y={TOP + 13} textAnchor={inside ? "start" : "end"}>
                      Down since {dateTime(outage.from)}
                    </text>
                  );
                })}
                {point && (
                  <g className="chart-cursor">
                    <path d={`M${px(point)} ${TOP}V${BASE}`} />
                    {point.ms !== null && <circle cx={px(point)} cy={y(point.ms)} r={4} />}
                  </g>
                )}
              </svg>
            )}
          </div>
        )}
      </div>
      {table && (
        // Focusable, so that the keyboard can scroll it.
        <div className="chart-table" role="region" aria-label="Response times" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th scope="col">From</th>
                <th scope="col">Median</th>
                <th scope="col">Failed</th>
              </tr>
            </thead>
            <tbody>
              {[...points].reverse().map((each) => (
                <tr key={each.at}>
                  <th scope="row">{dateTime(each.at)}</th>
                  <td>{each.ms === null ? "–" : millis(each.ms)}</td>
                  <td>{`${each.failures} of ${each.checks}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
