"""Pipeline orchestration: PBF → extract → network → population → facilities → payload."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import os
import pickle
import shutil
import time
import urllib.request

from . import export
from .config import CATEGORIES, CITIES
from .facilities import build_facilities
from .geo import LocalProjection, Polygonal, simplify_ring
from .network import build_graph, Snapper
from .osm import extract
from .population import model_population
from .spatial import FastPolygon, PolygonSet

PIPELINE_SCHEMA = 1  # bump when the Extract structure changes
USER_AGENT = "within-reach-pipeline/1.0 (+https://github.com/)"
# polygons of these categories mark land where untyped buildings are not homes
EXCLUSION_CATEGORIES = ("school", "clinic", "park", "childcare", "library", "station")


def download(url: str, dest: str, log=print) -> None:
    tmp = dest + ".part"
    log(f"downloading {url}")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as fp:
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        last = time.time()
        while chunk := r.read(1 << 20):
            fp.write(chunk)
            done += len(chunk)
            if time.time() - last > 5:
                last = time.time()
                log(f"  {done / 1e6:,.0f} / {total / 1e6:,.0f} MB")
    shutil.move(tmp, dest)


def extract_fingerprint(city) -> list:
    """Everything the extract stage depends on, in a canonical (sorted) form.

    repr() of frozensets is not stable across processes (string hashing is salted),
    so rules are serialised with sorted values — otherwise the cache would never hit.
    """

    def rules(rs):
        return [[k, sorted(v) if v is not None else None] for k, v in rs]

    cats = [
        [c.id, rules(c.rules), rules(c.exclude), c.name_pattern, c.polygon_access]
        for c in (CATEGORIES[cid] for cid in city.categories)
    ]
    return [sorted(city.control_boundary.tags.items()), list(city.extract_bbox), cats]


def cached_extract(city, pbf_path: str, cache_dir: str, log=print):
    """Stage cache: the PBF read is the slow part (minutes), everything after it is seconds.

    The key covers the PBF identity (size + mtime) and the city config, so editing tag
    rules or replacing the extract invalidates it automatically.
    """
    st = os.stat(pbf_path)
    key = hashlib.sha1(json.dumps([st.st_size, int(st.st_mtime), extract_fingerprint(city), PIPELINE_SCHEMA]).encode()).hexdigest()[:12]
    path = os.path.join(cache_dir, f"{city.id}.{key}.extract.pickle")
    if os.path.exists(path):
        log(f"[{city.id}] using cached extract {os.path.basename(path)}")
        with open(path, "rb") as fp:
            return pickle.load(fp)
    log(f"[{city.id}] extracting from {os.path.basename(pbf_path)}")
    ex = extract(city, pbf_path, city.extract_bbox, log)
    for old in os.listdir(cache_dir):
        if old.startswith(f"{city.id}.") and old.endswith(".extract.pickle"):
            os.remove(os.path.join(cache_dir, old))
    with open(path, "wb") as fp:
        pickle.dump(ex, fp, protocol=pickle.HIGHEST_PROTOCOL)
    return ex


def clip_ring(ring, w, s, e, n):
    """Sutherland–Hodgman clip of a ring to an axis-aligned window."""

    def clip(pts, inside, inter):
        out = []
        for i in range(len(pts)):
            cur, prev = pts[i], pts[i - 1]
            if inside(cur):
                if not inside(prev):
                    out.append(inter(prev, cur))
                out.append(cur)
            elif inside(prev):
                out.append(inter(prev, cur))
        return out

    def ix(x):
        return lambda a, b: (x, a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]))

    def iy(y):
        return lambda a, b: (a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]), y)

    pts = list(ring[:-1]) if ring[0] == ring[-1] else list(ring)
    for inside, inter in (
        (lambda p: p[0] >= w, ix(w)),
        (lambda p: p[0] <= e, ix(e)),
        (lambda p: p[1] >= s, iy(s)),
        (lambda p: p[1] <= n, iy(n)),
    ):
        if not pts:
            break
        pts = clip(pts, inside, inter)
    if len(pts) < 3:
        return None
    return pts + [pts[0]]


def expand_bbox(bbox, metres):
    w, s, e, n = bbox
    dlat = metres / 111_320
    dlon = metres / (111_320 * math.cos(math.radians((s + n) / 2)))
    return (w - dlon, s - dlat, e + dlon, n + dlat)


def build_city(city_id: str, cache_dir: str, out_root: str, allow_download: bool = False, log=print) -> dict:
    city = CITIES[city_id]
    t0 = time.time()
    os.makedirs(cache_dir, exist_ok=True)
    pbf_path = os.path.join(cache_dir, city.pbf_file)
    if not os.path.exists(pbf_path):
        if not allow_download:
            raise SystemExit(f"{pbf_path} missing — rerun with --download (fetches {city.pbf_url})")
        download(city.pbf_url, pbf_path, log)

    ex = cached_extract(city, pbf_path, cache_dir, log)

    # ---- areas ------------------------------------------------------------ #
    control_poly = Polygonal(ex.control_rings)
    if city.analysis_window:
        w, s, e, n = city.analysis_window
        rings = [r for r in (clip_ring(r, w, s, e, n) for r in ex.control_rings) if r]
        analysis_poly = Polygonal(rings)
    else:
        analysis_poly = control_poly
    aw, as_, ae, an = analysis_poly.bbox
    proj = LocalProjection((as_ + an) / 2, (aw + ae) / 2)
    extent = expand_bbox(analysis_poly.bbox, city.buffer_m)
    control = FastPolygon(control_poly)
    analysis = FastPolygon(analysis_poly)
    analysis_area_km2 = analysis_poly.area_m2(proj) / 1e6
    log(f"  analysis area {analysis_area_km2:,.1f} km², extent incl. {city.buffer_m / 1000:g} km buffer")

    # ---- network ---------------------------------------------------------- #
    graph = build_graph(ex.highways, extent, log)
    snapper = Snapper(graph, proj)

    # ---- population ------------------------------------------------------- #
    excl_polys = [Polygonal([f.coords]) for f in ex.landuse]
    excl_polys += [
        Polygonal(f.rings or [f.coords])
        for f, cats in ex.facilities
        if f.osm_type != "node" and len(f.coords) >= 4 and f.coords[0] == f.coords[-1] and any(c in EXCLUSION_CATEGORIES for c in cats)
    ]
    excluded = PolygonSet(excl_polys, proj)
    demand, pop_stats = model_population(ex.buildings, city, proj, control, analysis, excluded, snapper, log)

    # ---- facilities ------------------------------------------------------- #
    facs, fac_stats = build_facilities(ex.facilities, city.categories, proj, snapper, analysis, extent, log)

    # ---- export ----------------------------------------------------------- #
    out_dir = os.path.join(out_root, city.id)
    os.makedirs(out_dir, exist_ok=True)
    node_flags = [1 if analysis.contains(lo, la) else 0 for lo, la in zip(graph.lon, graph.lat)]
    sizes = {
        "graph.bin": export.write_graph(os.path.join(out_dir, "graph.bin"), graph.lon, graph.lat, graph.eu, graph.ev, graph.elen, node_flags, graph.eflags),
        "demand.bin": export.write_demand(os.path.join(out_dir, "demand.bin"), demand),
        "geometry.bin": export.write_geometry(os.path.join(out_dir, "geometry.bin"), graph.egeom),
    }
    fac_json = {
        c: [
            {
                "id": f.id,
                "name": f.name,
                "lon": f.lon,
                "lat": f.lat,
                "in": 1 if f.inside else 0,
                "pts": [[a.edge, round(a.along, 1), round(a.perp, 1)] for a in f.access],
            }
            for f in fs
        ]
        for c, fs in facs.items()
    }
    sizes["facilities.json"] = export.write_json(os.path.join(out_dir, "facilities.json"), fac_json)

    display = [simplify_ring(r, 8.0, proj) for r in analysis_poly.rings]
    meta = {
        "version": export.VERSION,
        "city": {"id": city.id, "name": city.name, "localName": city.local_name, "country": city.country},
        "generatedAt": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "osmTimestamp": ex.timestamp,
        "source": {"pbf": city.pbf_url, "license": "© OpenStreetMap contributors, ODbL 1.0"},
        "view": {"bounds": [round(v, 5) for v in analysis_poly.bbox], "extent": [round(v, 5) for v in extent]},
        "areaKm2": round(analysis_area_km2, 2),
        "boundary": {"type": "MultiPolygon", "coordinates": [[[[round(x, 6), round(y, 6)] for x, y in r]] for r in display]},
        "h3Resolution": city.h3_resolution,
        "population": {**pop_stats, "source": city.control_population_source},
        "graph": graph.stats,
        "categories": [
            {
                "id": c,
                "label": CATEGORIES[c].label,
                "note": CATEGORIES[c].note,
                "inside": fac_stats["counts"][c]["inside"],
                "buffer": fac_stats["counts"][c]["buffer"],
            }
            for c in city.categories
        ],
        "facilityStats": {"merged": fac_stats["merged"], "dropped": fac_stats["dropped"]},
        "defaultCategory": city.default_category,
        "defaultThreshold": city.default_threshold_min,
        "walkingPresets": list(city.walking_presets),
        "caveats": list(city.caveats),
        "extractStats": ex.stats,
        "files": sizes,
        "buildSeconds": round(time.time() - t0, 1),
    }
    export.write_json(os.path.join(out_dir, "meta.json"), meta)
    log(f"[{city.id}] done in {time.time() - t0:.0f}s → {out_dir}  ({sum(sizes.values()) / 1e6:.1f} MB)")
    return meta
