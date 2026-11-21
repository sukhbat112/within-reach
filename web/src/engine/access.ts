import { latLngToCell, cellToBoundary } from "h3-js";
import { NODE_INSIDE, type AccessPoint, type Demand, type Facility, type Geometry, type Graph, type Meta } from "./data";
import { PROFILES, edgeFactors, mpm, type Profile } from "./profiles";
import { MinHeap, Router } from "./router";

// --------------------------------------------------------------------------- //
// scenario model
// --------------------------------------------------------------------------- //

export interface AddedSite {
  id: string;
  node: number;
  lon: number;
  lat: number;
}

export interface Edits {
  added: AddedSite[];
  closed: string[];
}

export interface Params {
  cat: string;
  T: number; // threshold in minutes
  profile: string;
  crossBorder: boolean;
  edits: Record<string, Edits>;
  needs: string[]; // categories for the "everyday needs" layer
}

export type LayerId = "gap" | "time" | "count" | "sfca" | "needs" | "robust" | "change";

/** A facility (or proposed site) prepared for routing. */
export interface Source {
  key: string;
  name: string;
  lon: number;
  lat: number;
  seedNode: number[];
  seedDist: number[];
  seedPt: number[]; // index into `same` for each seed (-1 for node seeds)
  same: AccessPoint[]; // access points, for the same-edge shortcut
}

export interface Summary {
  pop: number;
  beyond: number;
  unreachable: number;
  median: number;
  p90: number;
  /** cumulative share of residents within x minutes, x = 0, step, 2·step, … */
  curve: number[];
  curveStep: number;
  facilities: number;
}

export interface ComputeResult {
  layer: LayerId;
  values: Float32Array; // one per hex (NaN = no value)
  summary: Summary;
  baseline?: Summary; // present when the category has edits
  delta?: { gained: number; lost: number; meanBefore: number; meanAfter: number };
  ms: number;
}

export interface Site {
  node: number;
  lon: number;
  lat: number;
  gain: number;
}

const CURVE_STEP = 0.5;
const HIST_STEP = 0.1;
const HIST_MAX = 180;
const MAX_CANDIDATES = 1800;

// --------------------------------------------------------------------------- //

export class Analysis {
  readonly meta: Meta;
  readonly g: Graph;
  readonly dem: Demand;
  readonly facilities: Record<string, Facility[]>;
  geom: Geometry | null = null;

  // hex grid
  readonly hexes: string[];
  readonly hexOf: Int32Array;
  readonly hexPop: Float64Array;
  readonly hexStart: Uint32Array; // CSR: demand points per hex
  readonly hexIdx: Uint32Array;

  private routers = new Map<string, Router>();
  private factors = new Map<string, Float32Array>();
  private nearestCache = new Map<string, Float32Array>();
  private edgeStamp: Uint32Array;
  private edgeGen = 0;

  constructor(meta: Meta, g: Graph, dem: Demand, facilities: Record<string, Facility[]>) {
    this.meta = meta;
    this.g = g;
    this.dem = dem;
    this.facilities = facilities;
    this.edgeStamp = new Uint32Array(g.m);

    const res = meta.h3Resolution;
    const index = new Map<string, number>();
    this.hexes = [];
    this.hexOf = new Int32Array(dem.n);
    for (let i = 0; i < dem.n; i++) {
      const h = latLngToCell(dem.lat[i], dem.lon[i], res);
      let k = index.get(h);
      if (k === undefined) {
        k = this.hexes.length;
        index.set(h, k);
        this.hexes.push(h);
      }
      this.hexOf[i] = k;
    }
    const H = this.hexes.length;
    this.hexPop = new Float64Array(H);
    const counts = new Uint32Array(H + 1);
    for (let i = 0; i < dem.n; i++) {
      this.hexPop[this.hexOf[i]] += dem.pop[i];
      counts[this.hexOf[i] + 1]++;
    }
    for (let h = 0; h < H; h++) counts[h + 1] += counts[h];
    this.hexStart = counts;
    const fill = counts.slice(0, H);
    this.hexIdx = new Uint32Array(dem.n);
    for (let i = 0; i < dem.n; i++) this.hexIdx[fill[this.hexOf[i]]++] = i;
  }

  // ---- helpers ------------------------------------------------------------ //

  hexGeoJSON() {
    return {
      type: "FeatureCollection" as const,
      features: this.hexes.map((h, i) => ({
        type: "Feature" as const,
        id: i,
        properties: { i, pop: Math.round(this.hexPop[i]) },
        geometry: { type: "Polygon" as const, coordinates: [cellToBoundary(h, true)] },
      })),
    };
  }

  profile(id: string): Profile {
    return PROFILES[id] ?? PROFILES.adult;
  }

  private factor(pid: string): Float32Array {
    let f = this.factors.get(pid);
    if (!f) {
      f = edgeFactors(this.g, this.profile(pid));
      this.factors.set(pid, f);
    }
    return f;
  }

  private router(pid: string): Router {
    let r = this.routers.get(pid);
    if (!r) {
      const f = this.factor(pid);
      const w = new Float32Array(this.g.m);
      for (let e = 0; e < this.g.m; e++) w[e] = this.g.len[e] * f[e];
      r = new Router(this.g, w);
      this.routers.set(pid, r);
    }
    return r;
  }

  /** Factor used for the partial edge between a point and the edge's ends. Residents
   *  can always leave their own street, so "avoid stairs" is capped rather than ∞. */
  private pf(f: Float32Array, e: number) {
    const k = f[e];
    return k > 3 ? 3 : k;
  }

  sources(cat: string, crossBorder: boolean, edits: Edits | undefined, pid: string): Source[] {
    const f = this.factor(pid);
    const { eu, ev, len } = this.g;
    const closed = new Set(edits?.closed ?? []);
    const out: Source[] = [];
    for (const fac of this.facilities[cat] ?? []) {
      if (closed.has(fac.id) || (!crossBorder && !fac.in)) continue;
      const s: Source = { key: fac.id, name: fac.name, lon: fac.lon, lat: fac.lat, seedNode: [], seedDist: [], seedPt: [], same: fac.pts };
      fac.pts.forEach(([e, a, p], k) => {
        const k2 = this.pf(f, e);
        s.seedNode.push(eu[e], ev[e]);
        s.seedDist.push(a * k2 + p, (len[e] - a) * k2 + p);
        s.seedPt.push(k, k);
      });
      out.push(s);
    }
    for (const site of edits?.added ?? []) {
      out.push({ key: site.id, name: "Proposed site", lon: site.lon, lat: site.lat, seedNode: [site.node], seedDist: [0], seedPt: [-1], same: [] });
    }
    return out;
  }

  /** Network distance (effective metres) from the router's current run to demand point i. */
  private demandDist(r: Router, f: Float32Array, i: number): number {
    const { eu, ev, len } = this.g;
    const e = this.dem.edge[i];
    const a = this.dem.along[i];
    const k = this.pf(f, e);
    const du = r.d(eu[e]) + a * k;
    const dv = r.d(ev[e]) + (len[e] - a) * k;
    return (du < dv ? du : dv) + this.dem.perp[i];
  }

  private sameEdge(f: Float32Array, i: number, s: Source): number {
    let best = Infinity;
    const e = this.dem.edge[i];
    for (const [pe, pa, pp] of s.same) {
      if (pe !== e) continue;
      const d = Math.abs(this.dem.along[i] - pa) * this.pf(f, e) + this.dem.perp[i] + pp;
      if (d < best) best = d;
    }
    return best;
  }

  private editsKey(e: Edits | undefined) {
    if (!e || (!e.added.length && !e.closed.length)) return "";
    return e.added.map((s) => s.node).join(",") + "|" + [...e.closed].sort().join(",");
  }

  // ---- nearest facility -------------------------------------------------- //

  /** Effective metres from every demand point to the nearest open facility of `cat`. */
  nearest(cat: string, pid: string, crossBorder: boolean, edits: Edits | undefined): Float32Array {
    const key = `${cat}|${pid}|${crossBorder ? 1 : 0}|${this.editsKey(edits)}`;
    const hit = this.nearestCache.get(key);
    if (hit) {
      this.nearestCache.delete(key);
      this.nearestCache.set(key, hit); // LRU refresh
      return hit;
    }
    const srcs = this.sources(cat, crossBorder, edits, pid);
    const r = this.router(pid);
    const f = this.factor(pid);
    const seedN: number[] = [];
    const seedD: number[] = [];
    for (const s of srcs) {
      seedN.push(...s.seedNode);
      seedD.push(...s.seedDist);
    }
    r.run(seedN, seedD);
    const out = new Float32Array(this.dem.n);
    for (let i = 0; i < this.dem.n; i++) out[i] = this.demandDist(r, f, i);
    // a resident on the same street segment as a facility can walk straight along it
    const { byEdgeStart, byEdgeIdx, along, perp } = this.dem;
    for (const s of srcs) {
      for (const [e, a, p] of s.same) {
        const k = this.pf(f, e);
        for (let j = byEdgeStart[e]; j < byEdgeStart[e + 1]; j++) {
          const i = byEdgeIdx[j];
          const d = Math.abs(along[i] - a) * k + perp[i] + p;
          if (d < out[i]) out[i] = d;
        }
      }
    }
    this.nearestCache.set(key, out);
    if (this.nearestCache.size > 48) this.nearestCache.delete(this.nearestCache.keys().next().value!);
    return out;
  }

  // ---- bounded per-facility reach (counts, 2SFCA, MCLP) ---------------------- //

  /** For each source, call visit(sourceIndex, demandIndex, distance) for every demand point within R. */
  private reach(srcs: Source[], pid: string, R: number, visit: (s: number, i: number, d: number) => void) {
    const r = this.router(pid);
    const f = this.factor(pid);
    const { adjStart, adjEdge } = this.g;
    const { byEdgeStart, byEdgeIdx } = this.dem;
    const stamp = this.edgeStamp;
    for (let s = 0; s < srcs.length; s++) {
      const src = srcs[s];
      r.run(src.seedNode, src.seedDist, R);
      const gen = ++this.edgeGen;
      const visitEdge = (e: number) => {
        if (stamp[e] === gen) return;
        stamp[e] = gen;
        for (let j = byEdgeStart[e]; j < byEdgeStart[e + 1]; j++) {
          const i = byEdgeIdx[j];
          let d = this.demandDist(r, f, i);
          if (src.same.length) {
            const d2 = this.sameEdge(f, i, src);
            if (d2 < d) d = d2;
          }
          if (d <= R) visit(s, i, d);
        }
      };
      for (let k = 0; k < r.nSettled; k++) {
        const u = r.settled[k];
        for (let a = adjStart[u]; a < adjStart[u + 1]; a++) visitEdge(adjEdge[a]);
      }
      for (const [e] of src.same) visitEdge(e);
    }
  }

  counts(p: Params): Uint16Array {
    const prof = this.profile(p.profile);
    const srcs = this.sources(p.cat, p.crossBorder, p.edits[p.cat], p.profile);
    const out = new Uint16Array(this.dem.n);
    this.reach(srcs, p.profile, p.T * mpm(prof), (_s, i) => {
      if (out[i] < 65535) out[i]++;
    });
    return out;
  }

  /** Two-step floating catchment (Luo & Wang 2003): facilities per 10 000 residents
   *  in reach, where each facility's capacity is shared by everyone who can reach it. */
  sfca(p: Params): Float32Array {
    const prof = this.profile(p.profile);
    const R = p.T * mpm(prof);
    const srcs = this.sources(p.cat, p.crossBorder, p.edits[p.cat], p.profile);
    const P = new Float64Array(srcs.length);
    const pop = this.dem.pop;
    this.reach(srcs, p.profile, R, (s, i) => {
      P[s] += pop[i];
    });
    const A = new Float32Array(this.dem.n);
    this.reach(srcs, p.profile, R, (s, i) => {
      if (P[s] > 0) A[i] += 10000 / P[s];
    });
    return A;
  }

  // ---- aggregation -------------------------------------------------------- //

  minutes(effM: Float32Array, pid: string): Float32Array {
    const k = 1 / mpm(this.profile(pid));
    return Float32Array.from(effM, (d) => d * k);
  }

  private hexMean(v: ArrayLike<number>, cap = Infinity): Float32Array {
    const H = this.hexes.length;
    const s = new Float64Array(H);
    const pop = this.dem.pop;
    for (let i = 0; i < this.dem.n; i++) {
      const x = v[i] > cap ? cap : v[i];
      s[this.hexOf[i]] += pop[i] * x;
    }
    return Float32Array.from(s, (x, h) => (this.hexPop[h] > 0 ? x / this.hexPop[h] : NaN));
  }

  private hexSum(pred: (i: number) => boolean): Float32Array {
    const H = this.hexes.length;
    const s = new Float32Array(H);
    for (let i = 0; i < this.dem.n; i++) if (pred(i)) s[this.hexOf[i]] += this.dem.pop[i];
    return s;
  }

  summarize(mins: Float32Array, T: number, facilities: number): Summary {
    const pop = this.dem.pop;
    const bins = Math.ceil(HIST_MAX / HIST_STEP);
    const hist = new Float64Array(bins + 1); // last bin: beyond HIST_MAX (incl. unreachable)
    let total = 0;
    let beyond = 0;
    let unreachable = 0;
    for (let i = 0; i < this.dem.n; i++) {
      const t = mins[i];
      const w = pop[i];
      total += w;
      if (t > T) beyond += w;
      if (!Number.isFinite(t)) unreachable += w;
      const b = t >= HIST_MAX || !Number.isFinite(t) ? bins : Math.floor(t / HIST_STEP);
      hist[b] += w;
    }
    const quantile = (q: number) => {
      let acc = 0;
      for (let b = 0; b <= bins; b++) {
        acc += hist[b];
        if (acc >= q * total) return b >= bins ? Infinity : (b + 0.5) * HIST_STEP;
      }
      return Infinity;
    };
    const curveMax = Math.max(30, Math.ceil((T * 2) / 5) * 5);
    const curve: number[] = [];
    let acc = 0;
    let b = 0;
    for (let x = 0; x <= curveMax + 1e-9; x += CURVE_STEP) {
      const lim = Math.round(x / HIST_STEP);
      while (b < lim && b < bins) acc += hist[b++];
      curve.push(total > 0 ? acc / total : 0);
    }
    return { pop: total, beyond, unreachable, median: quantile(0.5), p90: quantile(0.9), curve, curveStep: CURVE_STEP, facilities };
  }

  // ---- main entry --------------------------------------------------------- //

  compute(p: Params, layer: LayerId): ComputeResult {
    const t0 = performance.now();
    const edits = p.edits[p.cat];
    const hasEdits = !!edits && (edits.added.length > 0 || edits.closed.length > 0);
    const nSrc = this.sources(p.cat, p.crossBorder, edits, p.profile).length;
    const mins = this.minutes(this.nearest(p.cat, p.profile, p.crossBorder, edits), p.profile);
    const summary = this.summarize(mins, p.T, nSrc);
    let values: Float32Array;
    let baseline: Summary | undefined;
    let delta: ComputeResult["delta"];
    let base: Float32Array | undefined;
    if (hasEdits) {
      base = this.minutes(this.nearest(p.cat, p.profile, p.crossBorder, undefined), p.profile);
      baseline = this.summarize(base, p.T, this.sources(p.cat, p.crossBorder, undefined, p.profile).length);
      let gained = 0;
      let lost = 0;
      let sb = 0;
      let sa = 0;
      const pop = this.dem.pop;
      for (let i = 0; i < this.dem.n; i++) {
        const before = base[i] > p.T;
        const after = mins[i] > p.T;
        if (before && !after) gained += pop[i];
        if (!before && after) lost += pop[i];
        sb += pop[i] * Math.min(base[i], 90);
        sa += pop[i] * Math.min(mins[i], 90);
      }
      delta = { gained, lost, meanBefore: sb / summary.pop, meanAfter: sa / summary.pop };
    }

    switch (layer) {
      case "gap":
        values = this.hexSum((i) => mins[i] > p.T);
        break;
      case "time":
        values = this.hexMean(mins, 90);
        break;
      case "count":
        values = this.hexMean(this.counts(p));
        break;
      case "sfca":
        values = this.hexMean(this.sfca(p));
        break;
      case "needs": {
        const met = new Uint8Array(this.dem.n);
        for (const c of p.needs) {
          const m = this.minutes(this.nearest(c, p.profile, p.crossBorder, p.edits[c]), p.profile);
          for (let i = 0; i < this.dem.n; i++) if (m[i] <= p.T) met[i]++;
        }
        values = this.hexMean(met);
        break;
      }
      case "robust": {
        // class 3: >50 % of residents beyond T+5 · 2: beyond T · 1: beyond max(T-5, 1) · 0: covered
        const H = this.hexes.length;
        const lo = Math.max(1, p.T - 5);
        const s3 = this.hexSum((i) => mins[i] > p.T + 5);
        const s2 = this.hexSum((i) => mins[i] > p.T);
        const s1 = this.hexSum((i) => mins[i] > lo);
        values = new Float32Array(H);
        for (let h = 0; h < H; h++) {
          const half = this.hexPop[h] / 2;
          values[h] = s3[h] > half ? 3 : s2[h] > half ? 2 : s1[h] > half ? 1 : 0;
        }
        break;
      }
      case "change": {
        const b = base ?? mins;
        const before = this.hexMean(b, 90);
        const after = this.hexMean(mins, 90);
        values = Float32Array.from(after, (x, h) => x - before[h]);
        break;
      }
    }
    return { layer, values, summary, baseline, delta, ms: performance.now() - t0 };
  }

  // ---- per-hex detail ----------------------------------------------------- //

  hexDetail(p: Params, h: number) {
    const rows = this.meta.categories.map((c) => {
      const m = this.minutes(this.nearest(c.id, p.profile, p.crossBorder, p.edits[c.id]), p.profile);
      let s = 0;
      let within = 0;
      const pop = this.dem.pop;
      for (let j = this.hexStart[h]; j < this.hexStart[h + 1]; j++) {
        const i = this.hexIdx[j];
        s += pop[i] * Math.min(m[i], 90);
        if (m[i] <= p.T) within += pop[i];
      }
      return { id: c.id, label: c.label, minutes: s / this.hexPop[h], within: within / this.hexPop[h] };
    });
    return { hex: this.hexes[h], pop: this.hexPop[h], rows };
  }

  // ---- route to the nearest facility (for explanation) ---------------------- //

  route(p: Params, h: number) {
    if (!this.geom) return null;
    const pid = p.profile;
    const f = this.factor(pid);
    const r = this.router(pid);
    const srcs = this.sources(p.cat, p.crossBorder, p.edits[p.cat], pid);
    if (!srcs.length) return null;
    // most populous demand point of the hex stands in for "a resident here"
    let best = -1;
    for (let j = this.hexStart[h]; j < this.hexStart[h + 1]; j++) {
      const i = this.hexIdx[j];
      if (best < 0 || this.dem.pop[i] > this.dem.pop[best]) best = i;
    }
    const i = best;
    const seedN: number[] = [];
    const seedD: number[] = [];
    const seedSrc: number[] = [];
    const seedPt: number[] = [];
    srcs.forEach((s, si) => {
      seedN.push(...s.seedNode);
      seedD.push(...s.seedDist);
      s.seedNode.forEach((_, k) => {
        seedSrc.push(si);
        seedPt.push(s.seedPt[k]);
      });
    });
    r.run(seedN, seedD);
    const { eu, ev, len } = this.g;
    const e = this.dem.edge[i];
    const a = this.dem.along[i];
    const k = this.pf(f, e);
    const viaU = r.d(eu[e]) + a * k;
    const viaV = r.d(ev[e]) + (len[e] - a) * k;
    let sameBest = Infinity;
    let sameSrc = -1;
    let samePt: AccessPoint | null = null;
    srcs.forEach((s, si) => {
      for (const pt of s.same) {
        if (pt[0] !== e) continue;
        const d = Math.abs(a - pt[1]) * k + pt[2];
        if (d < sameBest) {
          sameBest = d;
          sameSrc = si;
          samePt = pt;
        }
      }
    });
    if (!Number.isFinite(Math.min(sameBest, viaU, viaV))) return { unreachable: true as const, minutes: Infinity, coords: [], facility: "" };
    const start: [number, number] = [this.dem.lon[i], this.dem.lat[i]];
    const coords: [number, number][] = [start];
    let srcIdx: number;
    let total: number;
    if (sameBest <= Math.min(viaU, viaV)) {
      const pt = samePt as unknown as AccessPoint;
      coords.push(...this.slice(e, a, pt[1]));
      srcIdx = sameSrc;
      total = sameBest + this.dem.perp[i];
    } else {
      const useU = viaU <= viaV;
      let x = useU ? eu[e] : ev[e];
      coords.push(...this.slice(e, a, useU ? 0 : len[e]));
      total = (useU ? viaU : viaV) + this.dem.perp[i];
      while (r.pred[x] >= 0) {
        const pe = r.pred[x];
        const y = eu[pe] === x ? ev[pe] : eu[pe];
        coords.push(...this.slice(pe, eu[pe] === x ? 0 : len[pe], eu[pe] === x ? len[pe] : 0));
        x = y;
      }
      const s = r.origin[x];
      srcIdx = seedSrc[s];
      const ptIdx = seedPt[s];
      if (ptIdx >= 0) {
        const [fe, fa] = srcs[srcIdx].same[ptIdx];
        coords.push(...this.slice(fe, eu[fe] === x ? 0 : len[fe], fa));
      }
    }
    const src = srcs[srcIdx];
    coords.push([src.lon, src.lat]);
    return { unreachable: false as const, minutes: total / mpm(this.profile(pid)), coords, facility: src.name || "Unnamed", lon: src.lon, lat: src.lat };
  }

  /** Sub-polyline of edge e between two distances along it (either direction). */
  private slice(e: number, from: number, to: number): [number, number][] {
    const geom = this.geom!;
    const o0 = geom.offsets[e];
    const o1 = geom.offsets[e + 1];
    const n = o1 - o0;
    const cum = new Float64Array(n);
    for (let k = 1; k < n; k++) {
      const dx = (geom.lon[o0 + k] - geom.lon[o0 + k - 1]) * Math.cos((geom.lat[o0 + k] * Math.PI) / 180);
      const dy = geom.lat[o0 + k] - geom.lat[o0 + k - 1];
      cum[k] = cum[k - 1] + Math.hypot(dx, dy);
    }
    const scale = cum[n - 1] > 0 ? this.g.len[e] / cum[n - 1] : 0;
    const at = (d: number): [number, number] => {
      const t = scale > 0 ? d / scale : 0;
      for (let k = 1; k < n; k++) {
        if (cum[k] >= t) {
          const seg = cum[k] - cum[k - 1];
          const u = seg > 0 ? (t - cum[k - 1]) / seg : 0;
          return [geom.lon[o0 + k - 1] + u * (geom.lon[o0 + k] - geom.lon[o0 + k - 1]), geom.lat[o0 + k - 1] + u * (geom.lat[o0 + k] - geom.lat[o0 + k - 1])];
        }
      }
      return [geom.lon[o1 - 1], geom.lat[o1 - 1]];
    };
    const out: [number, number][] = [at(from)];
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    const inner: [number, number][] = [];
    for (let k = 0; k < n; k++) {
      const d = cum[k] * scale;
      if (d > lo && d < hi) inner.push([geom.lon[o0 + k], geom.lat[o0 + k]]);
    }
    if (from > to) inner.reverse();
    out.push(...inner, at(to));
    return out;
  }

  // ---- "where should the next one go?" — greedy maximal covering (CELF) ------- //

  suggest(p: Params, k: number, progress?: (done: number, total: number) => void): Site[] {
    const pid = p.profile;
    const R = p.T * mpm(this.profile(pid));
    const f = this.factor(pid);
    const r = this.router(pid);
    const { eu, ev, len, adjStart, adjEdge, lon, lat, nodeFlags } = this.g;
    const { byEdgeStart, byEdgeIdx, pop } = this.dem;
    const cur = this.nearest(p.cat, pid, p.crossBorder, p.edits[p.cat]);
    const covered = new Uint8Array(this.dem.n);
    const seedN: number[] = [];
    const seedD: number[] = [];
    for (let i = 0; i < this.dem.n; i++) {
      if (cur[i] <= R) {
        covered[i] = 1;
        continue;
      }
      const e = this.dem.edge[i];
      const kk = this.pf(f, e);
      seedN.push(eu[e], ev[e]);
      seedD.push(this.dem.along[i] * kk + this.dem.perp[i], (len[e] - this.dem.along[i]) * kk + this.dem.perp[i]);
    }
    if (!seedN.length) return [];

    // candidates: inside nodes that can reach at least one uncovered resident, thinned on a grid
    r.run(seedN, seedD, R);
    let cell = 80;
    let cand: number[] = [];
    const lat0 = (this.meta.view.bounds[1] + this.meta.view.bounds[3]) / 2;
    const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
    for (;;) {
      const seen = new Set<number>();
      cand = [];
      for (let j = 0; j < r.nSettled; j++) {
        const u = r.settled[j];
        if (!(nodeFlags[u] & NODE_INSIDE)) continue;
        const key = Math.floor((lon[u] * kx) / cell) * 1e6 + Math.floor((lat[u] * 111320) / cell);
        if (seen.has(key)) continue;
        seen.add(key);
        cand.push(u);
      }
      if (cand.length <= MAX_CANDIDATES) break;
      cell *= 1.4;
    }

    const stamp = this.edgeStamp;
    const gainOf = (c: number, mark: boolean): number => {
      r.run([c], [0], R);
      const gen = ++this.edgeGen;
      let g = 0;
      for (let j = 0; j < r.nSettled; j++) {
        const u = r.settled[j];
        for (let a = adjStart[u]; a < adjStart[u + 1]; a++) {
          const e = adjEdge[a];
          if (stamp[e] === gen) continue;
          stamp[e] = gen;
          for (let q = byEdgeStart[e]; q < byEdgeStart[e + 1]; q++) {
            const i = byEdgeIdx[q];
            if (covered[i]) continue;
            if (this.demandDist(r, f, i) <= R) {
              g += pop[i];
              if (mark) covered[i] = 1;
            }
          }
        }
      }
      return g;
    };

    // CELF lazy greedy: marginal gains only shrink (coverage is submodular)
    const heap = new MinHeap(cand.length + 8);
    const gain = new Float64Array(cand.length);
    const iterOf = new Int32Array(cand.length);
    for (let c = 0; c < cand.length; c++) {
      gain[c] = gainOf(cand[c], false);
      if (gain[c] > 0) heap.push(-gain[c], c);
      if (progress && c % 100 === 0) progress(c, cand.length);
    }
    const sites: Site[] = [];
    for (let it = 0; it < k && heap.size > 0; it++) {
      for (;;) {
        const c = heap.pop();
        if (iterOf[c] === it) {
          const node = cand[c];
          const g = gainOf(node, true);
          if (g > 0) sites.push({ node, lon: lon[node], lat: lat[node], gain: g });
          break;
        }
        gain[c] = gainOf(cand[c], false);
        iterOf[c] = it;
        if (gain[c] > 0) heap.push(-gain[c], c);
        if (heap.size === 0) break;
      }
    }
    progress?.(cand.length, cand.length);
    return sites;
  }

  /** Nearest graph node to a clicked point (proposed sites sit on the network). */
  snap(lonQ: number, latQ: number): { node: number; lon: number; lat: number; dist: number } {
    const { lon, lat, n } = this.g;
    const kx = Math.cos((latQ * Math.PI) / 180);
    let best = 0;
    let bd = Infinity;
    for (let u = 0; u < n; u++) {
      const dx = (lon[u] - lonQ) * kx;
      const dy = lat[u] - latQ;
      const d = dx * dx + dy * dy;
      if (d < bd) {
        bd = d;
        best = u;
      }
    }
    return { node: best, lon: lon[best], lat: lat[best], dist: Math.sqrt(bd) * 111320 };
  }
}
