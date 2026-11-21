import { describe, expect, it } from "vitest";
import { Analysis, type Params } from "./access";
import { buildAdjacency, indexByEdge, type Demand, type Facility, type Graph, type Meta } from "./data";
import { MinHeap } from "./router";
import { mpm, PROFILES } from "./profiles";

/*
 * Toy network (metres):
 *
 *   0 ──e0 100── 1 ──e1 100── 2 ──e2 100── 3
 *   └──────────────── e3: stairs 150 ───────┘
 *
 * d0: on e1, 50 m from node 1, 10 m off-street, 100 people
 * d1: on e2, 90 m from node 2, on-street,        50 people
 */
function toy(facilities: Record<string, Facility[]>): Analysis {
  const eu = Uint32Array.from([0, 1, 2, 0]);
  const ev = Uint32Array.from([1, 2, 3, 3]);
  const lon = Float64Array.from([139.55, 139.551, 139.552, 139.553]);
  const lat = Float64Array.from([35.65, 35.65, 35.65, 35.65]);
  const g: Graph = {
    n: 4,
    m: 4,
    lon,
    lat,
    nodeFlags: Uint8Array.from([1, 1, 1, 1]),
    eu,
    ev,
    len: Float32Array.from([100, 100, 100, 150]),
    edgeFlags: Uint8Array.from([0, 0, 0, 1]),
    ...buildAdjacency(4, eu, ev),
  };
  const edge = Uint32Array.from([1, 2]);
  const dem: Demand = {
    n: 2,
    edge,
    along: Float32Array.from([50, 90]),
    perp: Float32Array.from([10, 0]),
    pop: Float32Array.from([100, 50]),
    lon: Float64Array.from([139.5515, 139.5529]),
    lat: Float64Array.from([35.6501, 35.65]),
    ...indexByEdge(edge, 4),
  };
  const meta = {
    h3Resolution: 9,
    view: { bounds: [139.55, 35.65, 139.553, 35.6501], extent: [139.55, 35.65, 139.553, 35.6501] },
    categories: Object.keys(facilities).map((id) => ({ id, label: id, note: "", inside: 0, buffer: 0 })),
  } as unknown as Meta;
  return new Analysis(meta, g, dem, facilities);
}

const fac = (id: string, pts: [number, number, number][], inside: 0 | 1 = 1): Facility => ({ id, name: id, lon: 139.55, lat: 35.65, in: inside, pts });
const params = (over: Partial<Params> = {}): Params => ({ cat: "c", T: 10, profile: "adult", crossBorder: true, edits: {}, needs: ["c"], ...over });

describe("MinHeap", () => {
  it("pops in key order", () => {
    const h = new MinHeap(2);
    [5, 1, 4, 2, 3, 0].forEach((k) => h.push(k, k * 10));
    const out: number[] = [];
    while (h.size) out.push(h.pop());
    expect(out).toEqual([0, 10, 20, 30, 40, 50]);
  });
});

describe("nearest facility", () => {
  it("routes through the network and uses partial edges + off-street distance", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]])] });
    const d = a.nearest("c", "adult", true, undefined);
    expect(d[0]).toBeCloseTo(100 + 50 + 10); // via node 1
    // node 3 is reached over the stairs: 150 m × 1.5 = 225, then 10 m back along e2
    expect(d[1]).toBeCloseTo(235);
  });

  it("avoids stairs for the stroller profile", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]])] });
    expect(a.nearest("c", "stroller", true, undefined)[1]).toBeCloseTo(200 + 90);
  });

  it("walks straight along a shared street segment", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]]), fac("B", [[1, 80, 5]])] });
    expect(a.nearest("c", "adult", true, undefined)[0]).toBeCloseTo(30 + 10 + 5);
  });

  it("honours closures, proposed sites and the cross-border toggle", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]]), fac("Out", [[2, 90, 0]], 0)] });
    expect(a.nearest("c", "adult", true, undefined)[1]).toBeCloseTo(0);
    expect(a.nearest("c", "adult", false, undefined)[1]).toBeCloseTo(235);
    const closed = a.nearest("c", "adult", true, { added: [], closed: ["Out"] });
    expect(closed[1]).toBeCloseTo(235);
    const added = a.nearest("c", "adult", false, { added: [{ id: "n1", node: 2, lon: 0, lat: 0 }], closed: [] });
    expect(added[1]).toBeCloseTo(90);
  });
});

describe("summaries and layers", () => {
  it("counts residents beyond the threshold", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]])] });
    // 160 m and 235 m at 80 m/min → 2.0 and 2.94 min
    const r = a.compute(params({ T: 2.5 }), "gap");
    expect(r.summary.pop).toBe(150);
    expect(r.summary.beyond).toBe(50);
    expect(r.summary.median).toBeCloseTo(2.05, 1);
  });

  it("reports what a proposed site changes", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]])] });
    const r = a.compute(params({ T: 2.5, edits: { c: { added: [{ id: "n", node: 3, lon: 0, lat: 0 }], closed: [] } } }), "change");
    expect(r.delta?.gained).toBe(50);
    expect(r.delta?.lost).toBe(0);
  });

  it("computes 2SFCA as supply per 10k residents in reach", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]]), fac("B", [[2, 100, 0]])] });
    const A = a.sfca(params({ T: 60 }));
    // both facilities reach all 150 residents → each resident sees 2 × 10000/150
    expect(A[0]).toBeCloseTo((2 * 10000) / 150, 3);
    expect(A[1]).toBeCloseTo((2 * 10000) / 150, 3);
  });

  it("counts facilities within reach", () => {
    const a = toy({ c: [fac("A", [[0, 0, 0]]), fac("B", [[2, 100, 0]])] });
    const R = 165 / mpm(PROFILES.adult); // minutes
    const c = a.counts(params({ T: R }));
    // d0 reaches A via node 1 (160 m) and B via node 2 (100 + 50 + 10 = 160 m);
    // d1 reaches B (10 m) but not A (235 m)
    expect(Array.from(c)).toEqual([2, 1]);
  });
});

describe("site suggestion (greedy max coverage)", () => {
  it("puts the first site where it covers the most uncovered residents", () => {
    const a = toy({ c: [] });
    const sites = a.suggest(params({ T: 60 / mpm(PROFILES.adult) }), 2);
    // R = 60 m: nodes 1 and 2 each reach d0 (50 + 10); node 3 reaches d1 (10 m).
    // d0 has more people, so it is covered first; then d1.
    expect([1, 2]).toContain(sites[0].node);
    expect(sites[0].gain).toBe(100);
    expect(sites[1].node).toBe(3);
    expect(sites[1].gain).toBe(50);
  });
});
