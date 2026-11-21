import { useMemo, useRef, useState } from "react";
import type { Summary } from "../engine/access";

interface Props {
  summary: Summary;
  baseline?: Summary;
  T: number;
  catLabel: string;
}

const W = 340;
const H = 150;
const M = { l: 34, r: 10, t: 10, b: 24 };

/** Cumulative share of residents within x minutes — the whole distribution behind the headline number. */
export function AccessCurve({ summary, baseline, T, catLabel }: Props) {
  const svg = useRef<SVGSVGElement>(null);
  const [hx, setHx] = useState<number | null>(null);
  const n = summary.curve.length;
  const xMax = (n - 1) * summary.curveStep;
  const x = (m: number) => M.l + (m / xMax) * (W - M.l - M.r);
  const y = (s: number) => M.t + (1 - s) * (H - M.t - M.b);

  const path = (c: number[]) => c.map((s, i) => `${i ? "L" : "M"}${x(i * summary.curveStep).toFixed(1)},${y(s).toFixed(1)}`).join("");
  const main = useMemo(() => path(summary.curve), [summary]); // eslint-disable-line react-hooks/exhaustive-deps
  const base = useMemo(() => (baseline ? path(baseline.curve) : null), [baseline]); // eslint-disable-line react-hooks/exhaustive-deps

  const xTicks = [];
  const step = xMax > 40 ? 10 : 5;
  for (let t = 0; t <= xMax + 1e-9; t += step) xTicks.push(t);

  const onMove = (e: React.PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const m = Math.max(0, Math.min(xMax, ((px - M.l) / (W - M.l - M.r)) * xMax));
    setHx(Math.round(m / summary.curveStep));
  };

  const hv = hx !== null ? summary.curve[Math.min(n - 1, hx)] : null;
  const hb = hx !== null && baseline ? baseline.curve[Math.min(baseline.curve.length - 1, hx)] : null;
  const tipLeft = hx !== null ? (x(hx * summary.curveStep) / W) * 100 : 0;

  return (
    <figure className="curve">
      <figcaption>
        <span>Share of residents within <em>x</em> minutes of {catLabel.toLowerCase()}</span>
        {baseline && (
          <span className="curve-legend" aria-label="legend">
            <i className="sw sw-main" /> with what-if <i className="sw sw-base" /> today
          </span>
        )}
      </figcaption>
      <div className="curve-wrap">
        <svg ref={svg} viewBox={`0 0 ${W} ${H}`} onPointerMove={onMove} onPointerLeave={() => setHx(null)} role="img" aria-label={`Cumulative access curve for ${catLabel}`}>
          {[0, 0.25, 0.5, 0.75, 1].map((s) => (
            <g key={s}>
              <line className="grid" x1={M.l} x2={W - M.r} y1={y(s)} y2={y(s)} />
              <text className="tick" x={M.l - 6} y={y(s) + 3.5} textAnchor="end">
                {Math.round(s * 100)}%
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} className="tick" x={x(t)} y={H - 6} textAnchor="middle">
              {t}
            </text>
          ))}
          <line className="axis" x1={M.l} x2={W - M.r} y1={y(0)} y2={y(0)} />
          <line className="threshold" x1={x(T)} x2={x(T)} y1={M.t} y2={y(0)} />
          <text className="tick tick-strong" x={x(T) + 4} y={M.t + 9}>
            {T} min
          </text>
          {base && <path className="line-base" d={base} />}
          <path className="line-main" d={main} />
          {hx !== null && (
            <g>
              <line className="crosshair" x1={x(hx * summary.curveStep)} x2={x(hx * summary.curveStep)} y1={M.t} y2={y(0)} />
              <circle className="dot" cx={x(hx * summary.curveStep)} cy={y(hv!)} r={4} />
            </g>
          )}
          <rect x={M.l} y={M.t} width={W - M.l - M.r} height={H - M.t - M.b} fill="transparent" />
        </svg>
        {hx !== null && (
          <div className="tip curve-tip" style={{ left: `${tipLeft}%` }}>
            <strong>{(hx * summary.curveStep).toFixed(1)} min</strong>
            <span>{(hv! * 100).toFixed(1)}% of residents</span>
            {hb !== null && <span className="muted">today {(hb * 100).toFixed(1)}%</span>}
          </div>
        )}
      </div>
    </figure>
  );
}
