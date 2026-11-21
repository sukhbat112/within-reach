// Smoke test against the real pipeline output (skipped when the payload is absent).
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Analysis, type LayerId, type Params } from "./access";
import { parseDemand, parseGeometry, parseGraph, type Facility, type Meta } from "./data";

const root = new URL("../../public/data/", import.meta.url);
const buf = (p: URL) => {
  const b = readFileSync(p);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};

for (const city of ["chofu", "ulaanbaatar"]) {
  const dir = new URL(`${city}/`, root);
  const present = existsSync(new URL("meta.json", dir));
  describe.skipIf(!present)(`real data: ${city}`, () => {
    const load = () => {
      const meta = JSON.parse(readFileSync(new URL("meta.json", dir), "utf8")) as Meta;
      const g = parseGraph(buf(new URL("graph.bin", dir)));
      const dem = parseDemand(buf(new URL("demand.bin", dir)), g.m);
      const fac = JSON.parse(readFileSync(new URL("facilities.json", dir), "utf8")) as Record<string, Facility[]>;
      const a = new Analysis(meta, g, dem, fac);
      a.geom = parseGeometry(buf(new URL("geometry.bin", dir)));
      return a;
    };

    it("conserves population and computes every layer", () => {
      const t0 = performance.now();
      const a = load();
      const tLoad = performance.now() - t0;
      const p: Params = { cat: a.meta.defaultCategory, T: 15, profile: "adult", crossBorder: true, edits: {}, needs: a.meta.categories.slice(0, 4).map((c) => c.id) };
      const times: Record<string, number> = {};
      for (const layer of ["gap", "time", "count", "sfca", "needs", "robust", "change"] as LayerId[]) {
        const r = a.compute(p, layer);
        times[layer] = Math.round(r.ms);
        expect(r.values.length).toBe(a.hexes.length);
        expect(r.summary.pop).toBeCloseTo(a.meta.population.analysis_population, -3);
        expect(r.summary.beyond).toBeLessThanOrEqual(r.summary.pop);
      }
      const t1 = performance.now();
      const sites = a.suggest(p, 3);
      const tSuggest = performance.now() - t1;
      expect(sites.length).toBeGreaterThan(0);
      // each suggested site must actually reduce the number of people beyond T
      const edited = { ...p, edits: { [p.cat]: { added: sites.map((s, i) => ({ id: `s${i}`, node: s.node, lon: s.lon, lat: s.lat })), closed: [] } } };
      const after = a.compute(edited, "change");
      const gain = sites.reduce((s, x) => s + x.gain, 0);
      expect(after.delta!.gained).toBeCloseTo(gain, -1);
      const busiest = a.hexPop.indexOf(Math.max(...a.hexPop));
      const route = a.route(p, busiest);
      expect(route && !route.unreachable && route.coords.length > 1).toBe(true);
      console.log(
        `${city}: ${a.g.n} nodes, ${a.dem.n} demand, ${a.hexes.length} hexes | load ${Math.round(tLoad)} ms | layers ${JSON.stringify(times)} | suggest ${Math.round(tSuggest)} ms → +${Math.round(gain)} people | beyond ${p.T} min: ${Math.round(after.baseline!.beyond)}`,
      );
    }, 120_000);
  });
}
