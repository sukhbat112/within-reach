import { EDGE_STEPS, EDGE_UNPAVED, type Graph } from "./data";

export interface Profile {
  id: string;
  label: string;
  detail: string;
  speedKmh: number;
  /** cost multiplier on stairs; Infinity = avoid stairs entirely */
  steps: number;
  /** cost multiplier on unpaved surfaces */
  unpaved: number;
}

// Speeds are assumptions, not measurements — that is why they are a control.
// 4.8 km/h ≈ 1.33 m/s (common planning default); 3.6 km/h ≈ 1.0 m/s is a typical
// design speed for older pedestrians; ice roughly halves comfortable speed on slopes.
export const PROFILES: Record<string, Profile> = {
  adult: { id: "adult", label: "Adult", detail: "4.8 km/h", speedKmh: 4.8, steps: 1.5, unpaved: 1 },
  older: { id: "older", label: "Older adult", detail: "3.6 km/h · stairs ×2", speedKmh: 3.6, steps: 2, unpaved: 1.15 },
  stroller: { id: "stroller", label: "Stroller / wheelchair", detail: "3.6 km/h · no stairs", speedKmh: 3.6, steps: Infinity, unpaved: 1.3 },
  winter: { id: "winter", label: "Winter ice", detail: "3.2 km/h · stairs ×2.5 · unpaved ×1.4", speedKmh: 3.2, steps: 2.5, unpaved: 1.4 },
};

/** metres per minute */
export const mpm = (p: Profile) => (p.speedKmh * 1000) / 60;

export function edgeFactors(g: Graph, p: Profile): Float32Array {
  const f = new Float32Array(g.m);
  for (let e = 0; e < g.m; e++) {
    let k = 1;
    const fl = g.edgeFlags[e];
    if (fl & EDGE_STEPS) k *= p.steps;
    if (fl & EDGE_UNPAVED) k *= p.unpaved;
    f[e] = k;
  }
  return f;
}
