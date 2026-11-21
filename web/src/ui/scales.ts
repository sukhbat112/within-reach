import type { LayerId } from "../engine/access";

// Reference palette (dataviz skill, palette.md): one-hue sequential blue ramp,
// blue↔red diverging with a neutral gray midpoint. Steps are documented hexes.
export const BLUE: Record<number, string> = {
  100: "#cde2fb",
  150: "#b7d3f6",
  200: "#9ec5f4",
  250: "#86b6ef",
  300: "#6da7ec",
  350: "#5598e7",
  400: "#3987e5",
  450: "#2a78d6",
  500: "#256abf",
  550: "#1c5cab",
  600: "#184f95",
  650: "#104281",
  700: "#0d366b",
};

export type Theme = "light" | "dark";

export interface LegendItem {
  color: string;
  label: string;
}

export interface Scale {
  /** MapLibre expression for fill-color driven by feature-state "v" */
  expr: unknown;
  legend: LegendItem[];
  title: string;
  note?: string;
}

const SEQ_STEPS = [150, 250, 350, 450, 550, 650];

function seqColors(n: number, theme: Theme): string[] {
  // spread n classes across the ramp; in dark mode the anchor flips so low values recede
  const idx = Array.from({ length: n }, (_, i) => SEQ_STEPS[Math.round((i * (SEQ_STEPS.length - 1)) / Math.max(1, n - 1))]);
  const cols = idx.map((s) => BLUE[s]);
  return theme === "dark" ? cols.reverse() : cols;
}

function mix(a: string, b: string, t: number): string {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return "#" + pa.map((v, i) => Math.round(v + (pb[i] - v) * t).toString(16).padStart(2, "0")).join("");
}

function divColors(theme: Theme): string[] {
  const mid = theme === "dark" ? "#383835" : "#f0efec";
  const blue = theme === "dark" ? "#3987e5" : "#1c5cab";
  const red = theme === "dark" ? "#e66767" : "#e34948";
  return [blue, mix(blue, mid, 0.4), mix(blue, mid, 0.75), mid, mix(red, mid, 0.75), mix(red, mid, 0.4), red];
}

/** The "no change" class is drawn almost transparent so only the change itself stands out. */
function withAlpha(hex: string, a: number): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return `rgba(${r},${g},${b},${a})`;
}

/** `step` expression: colors[0] below breaks[0], colors[k] in [breaks[k-1], breaks[k]) … */
function stepExpr(breaks: number[], colors: string[]) {
  const e: unknown[] = ["step", ["coalesce", ["feature-state", "v"], -1e9], "rgba(0,0,0,0)", -1e8, colors[0]];
  breaks.forEach((b, i) => e.push(b, colors[i + 1]));
  return e;
}

const fmtN = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : v >= 10 ? Math.round(v).toString() : v.toFixed(v < 1 ? 2 : 1).replace(/\.0+$/, ""));
const fmtMin = (v: number) => (Number.isInteger(v) ? `${v}` : v.toFixed(1));

function quantileBreaks(values: Float32Array, n: number, positiveOnly = true): number[] {
  const v = Array.from(values).filter((x) => Number.isFinite(x) && (!positiveOnly || x > 0)).sort((a, b) => a - b);
  if (!v.length) return [];
  const out: number[] = [];
  for (let k = 1; k < n; k++) {
    const q = v[Math.min(v.length - 1, Math.floor((k / n) * v.length))];
    const nice = niceRound(q);
    if (!out.length || nice > out[out.length - 1]) out.push(nice);
  }
  return out;
}

function niceRound(x: number): number {
  if (x <= 0) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(x)));
  const m = x / p;
  const nm = m < 1.5 ? 1 : m < 2.25 ? 2 : m < 3.5 ? 2.5 : m < 7.5 ? 5 : 10;
  return nm * p;
}

export function makeScale(layer: LayerId, values: Float32Array, T: number, theme: Theme, catLabel: string, needsCount: number): Scale {
  switch (layer) {
    case "gap": {
      const br = quantileBreaks(values, 5);
      const breaks = [0.5, ...br.filter((b) => b > 0.5)];
      const colors = seqColors(breaks.length + 1, theme);
      const legend: LegendItem[] = [{ color: colors[0], label: "0" }];
      breaks.forEach((b, i) => {
        const hi = breaks[i + 1];
        legend.push({ color: colors[i + 1], label: hi ? `${fmtN(Math.max(1, b))}–${fmtN(hi)}` : `${fmtN(Math.max(1, b))}+` });
      });
      return { expr: stepExpr(breaks, colors), legend, title: `Residents > ${T} min from ${catLabel.toLowerCase()}`, note: "per hexagon" };
    }
    case "time": {
      const raw = [T / 3, (2 * T) / 3, T, 1.5 * T, 2 * T].map((x) => Math.round(x * 2) / 2);
      const breaks = raw.filter((b, i) => i === 0 || b > raw[i - 1]);
      const colors = seqColors(breaks.length + 1, theme);
      const legend = colors.map((c, i) => ({
        color: c,
        label: i === 0 ? `< ${fmtMin(breaks[0])}` : i === breaks.length ? `${fmtMin(breaks[i - 1])}+` : `${fmtMin(breaks[i - 1])}–${fmtMin(breaks[i])}`,
      }));
      return { expr: stepExpr(breaks, colors), legend, title: `Walk to nearest ${catLabel.toLowerCase()} (min)`, note: `threshold ${T} min` };
    }
    case "count": {
      const breaks = [0.5, 1.5, 2.5, 4.5, 9.5];
      const labels = ["0", "1", "2", "3–4", "5–9", "10+"];
      const colors = seqColors(6, theme);
      return { expr: stepExpr(breaks, colors), legend: colors.map((c, i) => ({ color: c, label: labels[i] })), title: `${catLabel} within ${T} min`, note: "average per resident" };
    }
    case "sfca": {
      const br = quantileBreaks(values, 5, false).filter((b) => b > 0);
      const breaks = [1e-6, ...br];
      const colors = seqColors(breaks.length + 1, theme);
      const legend: LegendItem[] = [{ color: colors[0], label: "none" }];
      breaks.forEach((b, i) => {
        const hi = breaks[i + 1];
        const lo = i === 0 ? 0 : b;
        legend.push({ color: colors[i + 1], label: hi ? `${fmtN(lo)}–${fmtN(hi)}` : `${fmtN(lo)}+` });
      });
      return { expr: stepExpr(breaks, colors), legend, title: `${catLabel} per 10,000 residents in reach`, note: "two-step floating catchment" };
    }
    case "needs": {
      const n = Math.max(1, needsCount);
      const breaks = Array.from({ length: n }, (_, k) => k + 0.5);
      const colors = seqColors(n + 1, theme);
      return {
        expr: stepExpr(breaks, colors),
        legend: colors.map((c, i) => ({ color: c, label: `${i}` })),
        title: `Everyday needs within ${T} min`,
        note: `of ${n} selected`,
      };
    }
    case "robust": {
      const colors = theme === "dark" ? [BLUE[650], BLUE[450], BLUE[300], BLUE[150]] : [BLUE[150], BLUE[300], BLUE[450], BLUE[650]];
      const lo = Math.max(1, T - 5);
      return {
        expr: stepExpr([0.5, 1.5, 2.5], colors),
        legend: [
          { color: colors[0], label: `Covered even at ${lo} min` },
          { color: colors[1], label: `Gap only if strict (${lo} min)` },
          { color: colors[2], label: `Gap at ${T} min` },
          { color: colors[3], label: `Robust gap (still at ${T + 5} min)` },
        ],
        title: "How robust is the gap?",
        note: "majority of residents in the hexagon",
      };
    }
    case "change": {
      const breaks = [-5, -2, -0.25, 0.25, 2, 5];
      const colors = divColors(theme);
      const fill = colors.map((c, i) => (i === 3 ? withAlpha(c, 0.25) : c));
      const labels = ["5+ min faster", "2–5 faster", "< 2 faster", "no change", "< 2 slower", "2–5 slower", "5+ min slower"];
      return { expr: stepExpr(breaks, fill), legend: colors.map((c, i) => ({ color: c, label: labels[i] })), title: "Change in average walk", note: "your what-if vs today" };
    }
  }
}
