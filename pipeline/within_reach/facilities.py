"""Facilities: OSM features → deduplicated sites with one or more network access points."""

from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass, field

from .config import CATEGORIES
from .geo import LocalProjection, Polygonal, ring_area_m2, ring_centroid, haversine
from .network import Snap, Snapper
from .osm import Feature
from .spatial import FastPolygon, Grid

BOUNDARY_SPACING_M = 60.0
MAX_BOUNDARY_POINTS = 16
LARGE_SITE_M2 = 2500.0
MAX_ACCESS_SNAP_M = 400.0


@dataclass
class Facility:
    id: str
    name: str
    lon: float
    lat: float
    inside: bool
    access: list[Snap] = field(default_factory=list)
    polygon: Polygonal | None = None
    merged: int = 1


def _name(tags: dict[str, str]) -> str:
    return tags.get("name") or tags.get("name:en") or tags.get("brand") or tags.get("operator") or ""


def _boundary_samples(ring: list[tuple[float, float]], proj: LocalProjection) -> list[tuple[float, float]]:
    pts = [proj.fwd(lo, la) for lo, la in ring]
    perim = sum(math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1))
    if perim <= 0:
        return [ring[0]]
    step = max(BOUNDARY_SPACING_M, perim / MAX_BOUNDARY_POINTS)
    out = []
    target = 0.0
    acc = 0.0
    for i in range(len(pts) - 1):
        (x0, y0), (x1, y1) = pts[i], pts[i + 1]
        sl = math.hypot(x1 - x0, y1 - y0)
        while target <= acc + sl and sl > 0:
            t = (target - acc) / sl
            out.append(proj.inv(x0 + t * (x1 - x0), y0 + t * (y1 - y0)))
            target += step
        acc += sl
    return out


def build_facilities(
    features: list[tuple[Feature, list[str]]],
    categories: tuple[str, ...],
    proj: LocalProjection,
    snapper: Snapper,
    analysis: FastPolygon,
    extent: tuple[float, float, float, float],
    log=print,
) -> tuple[dict[str, list[Facility]], dict]:
    w, s, e, n = extent
    by_cat: dict[str, list[Facility]] = {c: [] for c in categories}
    drop = Counter()

    for f, cats in features:
        tags = f.tags
        polygon = None
        if f.osm_type == "node":
            lon, lat = f.coords[0]
            samples = [(lon, lat)]
        else:
            ring = f.coords
            closed = ring[0] == ring[-1] and len(ring) >= 4
            if not closed:
                lon, lat = ring[len(ring) // 2]
                samples = [(lon, lat)]
            else:
                polygon = Polygonal(f.rings or [ring])
                lon, lat = ring_centroid(ring, proj)
                area = ring_area_m2(ring, proj)
                samples = None  # decided per category
        if not (w <= lon <= e and s <= lat <= n):
            continue
        inside = analysis.contains(lon, lat)
        for c in cats:
            cat = CATEGORIES[c]
            if polygon is not None:
                if cat.polygon_access == "boundary" and area >= LARGE_SITE_M2:
                    pts = _boundary_samples(f.coords, proj)
                else:
                    pts = [(lon, lat)]
            else:
                pts = samples  # type: ignore[assignment]
            fac = Facility(f"{f.osm_type[0]}{f.osm_id}", _name(tags), round(lon, 6), round(lat, 6), inside, polygon=polygon)
            seen_bins: set[tuple[int, int]] = set()
            for plon, plat in pts:
                sn = snapper.snap(plon, plat, max_dist=MAX_ACCESS_SNAP_M)
                if sn is None:
                    continue
                key = (sn.edge, int(sn.along // 20))
                if key in seen_bins:
                    continue
                seen_bins.add(key)
                fac.access.append(sn)
            if not fac.access:
                drop[f"{c}: not near the walking network"] += 1
                continue
            by_cat[c].append(fac)

    # ---- dedupe ----------------------------------------------------------- #
    stats: dict = {"dropped": {}, "merged": {}}
    for c, facs in by_cat.items():
        polys = [f for f in facs if f.polygon is not None]
        out: list[Facility] = list(polys)
        # a node inside a mapped outline of the same category is the same place
        merged = 0
        for f in facs:
            if f.polygon is not None:
                continue
            if any(p.polygon.contains(f.lon, f.lat) for p in polys if p.polygon and _close(p, f, 600)):  # type: ignore[union-attr]
                merged += 1
                continue
            out.append(f)
        # same name within 80 m (bus stops for both directions, duplicate POIs)
        radius = 80.0 if c == "bus_stop" else 40.0
        grid = Grid(100.0)
        final: list[Facility] = []
        for f in out:
            x, y = proj.fwd(f.lon, f.lat)
            twin = None
            for j in grid.near(x, y, radius):
                g = final[j]
                if (g.name == f.name or (c == "bus_stop" and not f.name)) and haversine(f.lat, f.lon, g.lat, g.lon) <= radius:
                    twin = g
                    break
            if twin is not None:
                twin.access.extend(f.access)
                twin.merged += 1
                twin.inside = twin.inside or f.inside
                merged += 1
                continue
            grid.insert(len(final), x, y, x, y)
            final.append(f)
        by_cat[c] = final
        stats["merged"][c] = merged
    stats["dropped"] = dict(drop)
    stats["counts"] = {c: {"inside": sum(f.inside for f in fs), "buffer": sum(not f.inside for f in fs)} for c, fs in by_cat.items()}
    log("  facilities: " + ", ".join(f"{c} {v['inside']}+{v['buffer']}" for c, v in stats["counts"].items()))
    return by_cat, stats


def _close(a: Facility, b: Facility, m: float) -> bool:
    return haversine(a.lat, a.lon, b.lat, b.lon) <= m
