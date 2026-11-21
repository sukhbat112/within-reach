// Binary payload readers. Formats are documented in pipeline/within_reach/export.py.

export interface CategoryMeta {
  id: string;
  label: string;
  note: string;
  inside: number;
  buffer: number;
}

export interface Meta {
  version: number;
  city: { id: string; name: string; localName: string; country: string };
  generatedAt: string;
  osmTimestamp: string | null;
  source: { pbf: string; license: string };
  view: { bounds: [number, number, number, number]; extent: [number, number, number, number] };
  areaKm2: number;
  boundary: { type: "MultiPolygon"; coordinates: number[][][][] };
  h3Resolution: number;
  population: {
    control_population: number;
    analysis_population: number;
    buildings_residential_in_analysis: number;
    demand_points: number;
    persons_per_dwelling: number;
    reference_household_size: number | null;
    reference_household_source: string;
    snap_distance_m: { p50: number; p90: number; p99: number };
    exclusion_reasons: Record<string, number>;
    source: string;
  };
  graph: { nodes: number; edges: number; km: number; dropped_fragment_nodes: number; components: number };
  categories: CategoryMeta[];
  defaultCategory: string;
  defaultThreshold?: number;
  walkingPresets: string[];
  caveats: string[];
  files: Record<string, number>;
}

/** [edge, metres along edge from u, perpendicular metres to the network] */
export type AccessPoint = [number, number, number];

export interface Facility {
  id: string;
  name: string;
  lon: number;
  lat: number;
  in: 0 | 1;
  pts: AccessPoint[];
}

export interface Graph {
  n: number;
  m: number;
  lon: Float64Array;
  lat: Float64Array;
  nodeFlags: Uint8Array; // bit 0: inside analysis area
  eu: Uint32Array;
  ev: Uint32Array;
  len: Float32Array;
  edgeFlags: Uint8Array; // bit 0: steps, bit 1: unpaved
  // CSR adjacency (undirected): for node u, slots adjStart[u]..adjStart[u+1]
  adjStart: Uint32Array;
  adjTo: Uint32Array;
  adjEdge: Uint32Array;
}

export interface Demand {
  n: number;
  edge: Uint32Array;
  along: Float32Array;
  perp: Float32Array;
  pop: Float32Array;
  lon: Float64Array;
  lat: Float64Array;
  // CSR: demand points per edge
  byEdgeStart: Uint32Array;
  byEdgeIdx: Uint32Array;
}

export interface Geometry {
  offsets: Uint32Array;
  lon: Float64Array;
  lat: Float64Array;
}

export const EDGE_STEPS = 1;
export const EDGE_UNPAVED = 2;
export const NODE_INSIDE = 1;

function checkMagic(buf: ArrayBuffer, magic: string): DataView {
  const dv = new DataView(buf);
  const got = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (got !== magic) throw new Error(`bad payload: expected ${magic}, got ${got}`);
  const version = dv.getUint32(4, true);
  if (version !== 1) throw new Error(`unsupported payload version ${version}`);
  return dv;
}

const deg = (a: Int32Array) => Float64Array.from(a, (v) => v * 1e-6);

export function parseGraph(buf: ArrayBuffer): Graph {
  const dv = checkMagic(buf, "WRG1");
  const n = dv.getUint32(8, true);
  const m = dv.getUint32(12, true);
  let o = 16;
  const lon = deg(new Int32Array(buf, o, n));
  o += 4 * n;
  const lat = deg(new Int32Array(buf, o, n));
  o += 4 * n;
  const eu = new Uint32Array(buf, o, m);
  o += 4 * m;
  const ev = new Uint32Array(buf, o, m);
  o += 4 * m;
  const len = new Float32Array(buf, o, m);
  o += 4 * m;
  const nodeFlags = new Uint8Array(buf, o, n);
  o += n;
  const edgeFlags = new Uint8Array(buf, o, m);
  return { n, m, lon, lat, eu, ev, len, nodeFlags, edgeFlags, ...buildAdjacency(n, eu, ev) };
}

export function buildAdjacency(n: number, eu: Uint32Array, ev: Uint32Array) {
  const m = eu.length;
  const deg = new Uint32Array(n + 1);
  for (let e = 0; e < m; e++) {
    deg[eu[e]]++;
    deg[ev[e]]++;
  }
  const adjStart = new Uint32Array(n + 1);
  for (let u = 0; u < n; u++) adjStart[u + 1] = adjStart[u] + deg[u];
  const fill = adjStart.slice(0, n);
  const adjTo = new Uint32Array(2 * m);
  const adjEdge = new Uint32Array(2 * m);
  for (let e = 0; e < m; e++) {
    const a = eu[e];
    const b = ev[e];
    adjTo[fill[a]] = b;
    adjEdge[fill[a]++] = e;
    adjTo[fill[b]] = a;
    adjEdge[fill[b]++] = e;
  }
  return { adjStart, adjTo, adjEdge };
}

export function parseDemand(buf: ArrayBuffer, edgeCount: number): Demand {
  const dv = checkMagic(buf, "WRD1");
  const n = dv.getUint32(8, true);
  let o = 16;
  const edge = new Uint32Array(buf, o, n);
  o += 4 * n;
  const along = new Float32Array(buf, o, n);
  o += 4 * n;
  const perp = new Float32Array(buf, o, n);
  o += 4 * n;
  const pop = new Float32Array(buf, o, n);
  o += 4 * n;
  const lon = deg(new Int32Array(buf, o, n));
  o += 4 * n;
  const lat = deg(new Int32Array(buf, o, n));
  return { n, edge, along, perp, pop, lon, lat, ...indexByEdge(edge, edgeCount) };
}

export function indexByEdge(edge: Uint32Array, edgeCount: number) {
  const byEdgeStart = new Uint32Array(edgeCount + 1);
  for (let i = 0; i < edge.length; i++) byEdgeStart[edge[i] + 1]++;
  for (let e = 0; e < edgeCount; e++) byEdgeStart[e + 1] += byEdgeStart[e];
  const fill = byEdgeStart.slice(0, edgeCount);
  const byEdgeIdx = new Uint32Array(edge.length);
  for (let i = 0; i < edge.length; i++) byEdgeIdx[fill[edge[i]]++] = i;
  return { byEdgeStart, byEdgeIdx };
}

export function parseGeometry(buf: ArrayBuffer): Geometry {
  const dv = checkMagic(buf, "WRE1");
  const m = dv.getUint32(8, true);
  const p = dv.getUint32(12, true);
  let o = 16;
  const offsets = new Uint32Array(buf, o, m + 1);
  o += 4 * (m + 1);
  const lon = deg(new Int32Array(buf, o, p));
  o += 4 * p;
  const lat = deg(new Int32Array(buf, o, p));
  return { offsets, lon, lat };
}
