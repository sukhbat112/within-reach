/// <reference lib="webworker" />
// All routing runs here so sliders and map stay responsive on the main thread.
import { Analysis, type LayerId, type Params } from "./access";
import { parseDemand, parseGeometry, parseGraph, type Facility, type Meta } from "./data";

export type Request =
  | { type: "load"; base: string; city: string }
  | { type: "compute"; params: Params; layer: LayerId }
  | { type: "detail"; params: Params; hex: number }
  | { type: "route"; params: Params; hex: number }
  | { type: "suggest"; params: Params; k: number }
  | { type: "snap"; lon: number; lat: number };

let analysis: Analysis | null = null;
let loading: string | null = null;

async function fetchBuf(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.arrayBuffer();
}

async function fetchJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json() as Promise<T>;
}

async function handle(id: number, msg: Request) {
  switch (msg.type) {
    case "load": {
      loading = msg.city;
      const root = new URL(`data/${msg.city}/`, msg.base).href;
      const [meta, graphBuf, demandBuf, facilities] = await Promise.all([
        fetchJson<Meta>(root + "meta.json"),
        fetchBuf(root + "graph.bin"),
        fetchBuf(root + "demand.bin"),
        fetchJson<Record<string, Facility[]>>(root + "facilities.json"),
      ]);
      const g = parseGraph(graphBuf);
      const a = new Analysis(meta, g, parseDemand(demandBuf, g.m), facilities);
      if (loading !== msg.city) return reply(id, null); // superseded by a newer load
      analysis = a;
      // route geometry is only needed on click — fetch it in the background
      fetchBuf(root + "geometry.bin")
        .then((b) => {
          if (analysis === a) a.geom = parseGeometry(b);
        })
        .catch(() => undefined);
      return reply(id, { meta, hexes: a.hexGeoJSON(), facilities });
    }
    case "compute": {
      const res = need().compute(msg.params, msg.layer);
      return reply(id, res, [res.values.buffer as ArrayBuffer]);
    }
    case "detail":
      return reply(id, need().hexDetail(msg.params, msg.hex));
    case "route":
      return reply(id, need().route(msg.params, msg.hex));
    case "suggest": {
      const sites = need().suggest(msg.params, msg.k, (done, total) => self.postMessage({ id, progress: done / Math.max(1, total) }));
      return reply(id, sites);
    }
    case "snap":
      return reply(id, need().snap(msg.lon, msg.lat));
  }
}

function need(): Analysis {
  if (!analysis) throw new Error("no city loaded");
  return analysis;
}

function reply(id: number, result: unknown, transfer: Transferable[] = []) {
  self.postMessage({ id, ok: true, result }, { transfer });
}

self.onmessage = (ev: MessageEvent<{ id: number; msg: Request }>) => {
  const { id, msg } = ev.data;
  handle(id, msg).catch((err: unknown) => self.postMessage({ id, ok: false, error: String(err instanceof Error ? err.message : err) }));
};
