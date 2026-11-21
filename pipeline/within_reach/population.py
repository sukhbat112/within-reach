"""Dasymetric population model: an official control total spread over *dwellings*
estimated from OSM buildings.

    floor(building)     = footprint area × storeys            (0 if not residential)
    dwellings(building) = 1                                    small, low buildings (house, ger)
                        = floor / typical dwelling size        multi-storey blocks
    pop(building)       = control_total × dwellings / Σ dwellings inside the control boundary

Weighting by floor area alone would give a 25 m² ger (often a family of four) the
weight of half a studio flat; weighting by dwellings matches how people actually
live. The implied persons-per-dwelling is reported next to the census household
size as a sanity check.

Then buildings are snapped to the walking network and aggregated into *demand
points* (25 m bins along each edge) to keep the browser payload small.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from dataclasses import dataclass

from .config import NON_RESIDENTIAL_BUILDINGS, NON_RESIDENTIAL_KEYS, City
from .geo import LocalProjection, ring_area_m2, ring_centroid
from .network import Snapper
from .osm import Feature
from .spatial import FastPolygon, PolygonSet

RESIDENTIAL_TYPES = frozenset("house detached semidetached_house terrace apartments residential dormitory ger bungalow cabin hut baishin static_caravan farm".split())
_LEVELS_RE = re.compile(r"\d+(?:\.\d+)?")
BIN_M = 25.0


@dataclass
class DemandPoint:
    edge: int
    along: float
    perp: float
    pop: float
    lon: float
    lat: float


def parse_levels(v: str | None) -> float | None:
    if not v:
        return None
    nums = [float(x) for x in _LEVELS_RE.findall(v)]
    if not nums:
        return None
    lv = max(nums)
    return lv if 1 <= lv <= 80 else None


def building_weight(f: Feature, city: City, proj: LocalProjection, excluded: PolygonSet | None, why: Counter) -> tuple[float, float, float]:
    """Return (estimated dwellings, lon, lat); 0 means 'not counted as housing'."""
    tags = f.tags
    btype = tags.get("building", "yes")
    lon, lat = ring_centroid(f.coords, proj)
    if btype in NON_RESIDENTIAL_BUILDINGS:
        why["non-residential building type"] += 1
        return 0.0, lon, lat
    if any(k in tags for k in NON_RESIDENTIAL_KEYS):
        why["has shop/amenity/office tags"] += 1
        return 0.0, lon, lat
    area = ring_area_m2(f.coords, proj)
    min_area = 10 if btype == "ger" else 20
    if area < min_area:
        why["too small (shed, kiosk)"] += 1
        return 0.0, lon, lat
    if btype not in RESIDENTIAL_TYPES and excluded is not None and excluded.contains(lon, lat):
        why["untyped, inside non-residential land"] += 1
        return 0.0, lon, lat
    levels = parse_levels(tags.get("building:levels"))
    if levels is None:
        rules = city.levels
        if btype in rules.by_type:
            levels = rules.by_type[btype]
        elif area >= rules.large_footprint_m2:
            levels = rules.large_footprint_levels
        else:
            levels = rules.default
        why["levels assumed"] += 1
    else:
        why["levels from tag"] += 1
    rules = city.levels
    untagged = btype == "yes"
    if area <= rules.single_household_max_m2 and levels <= rules.single_household_max_levels:
        if untagged and area < rules.outbuilding_max_m2:
            why["small untagged (likely outbuilding)"] += 1
            return rules.outbuilding_households, lon, lat
        why["single household"] += 1
        return 1.0, lon, lat
    dwellings = max(1.0, area * levels / rules.dwelling_m2)
    if untagged and "building:levels" not in tags:
        why["untagged block (partly residential)"] += 1
        return max(1.0, dwellings * rules.untagged_block_share), lon, lat
    why["multi-dwelling block"] += 1
    return dwellings, lon, lat


def model_population(
    buildings: list[Feature],
    city: City,
    proj: LocalProjection,
    control: FastPolygon,
    analysis: FastPolygon,
    excluded: PolygonSet | None,
    snapper: Snapper,
    log=print,
) -> tuple[list[DemandPoint], dict]:
    why: Counter = Counter()
    total_w = 0.0
    kept: list[tuple[float, float, float]] = []  # weight, lon, lat (inside analysis)
    for f in buildings:
        w, lon, lat = building_weight(f, city, proj, excluded, why)
        if w <= 0 or not control.contains(lon, lat):
            continue
        total_w += w
        if analysis.contains(lon, lat):
            kept.append((w, lon, lat))
    if total_w <= 0:
        raise SystemExit("no residential buildings found inside the control boundary")
    scale = city.control_population / total_w
    analysed_pop = sum(w for w, _, _ in kept) * scale

    bins: dict[tuple[int, int], list[float]] = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0, 0.0])
    unsnapped = 0
    perps: list[float] = []
    for w, lon, lat in kept:
        sn = snapper.snap(lon, lat)
        if sn is None:
            unsnapped += 1
            continue
        p = w * scale
        b = bins[(sn.edge, int(sn.along // BIN_M))]
        b[0] += p
        b[1] += p * sn.along
        b[2] += p * sn.perp
        b[3] += p * lon
        b[4] += p * lat
        perps.append(sn.perp)

    points = [
        DemandPoint(edge, b[1] / b[0], b[2] / b[0], b[0], b[3] / b[0], b[4] / b[0])
        for (edge, _), b in bins.items()
        if b[0] > 0
    ]
    perps.sort()

    def pct(q: float) -> float:
        return round(perps[min(len(perps) - 1, int(q * len(perps)))], 1) if perps else 0.0

    stats = {
        "buildings_total": len(buildings),
        "buildings_residential_in_analysis": len(kept),
        "buildings_unsnapped": unsnapped,
        "exclusion_reasons": dict(why.most_common()),
        "dwellings_in_control_area": round(total_w),
        "persons_per_dwelling": round(scale, 2),
        "reference_household_size": city.levels.reference_household_size,
        "reference_household_source": city.levels.reference_household_source,
        "control_population": city.control_population,
        "analysis_population": round(analysed_pop),
        "demand_points": len(points),
        "snap_distance_m": {"p50": pct(0.5), "p90": pct(0.9), "p99": pct(0.99)},
    }
    log(
        f"  population: {len(kept):,} residential buildings, {stats['analysis_population']:,} people in analysis area "
        f"({stats['persons_per_dwelling']} persons/dwelling vs census {city.levels.reference_household_size}), {len(points):,} demand points, snap p90 {pct(0.9)} m"
    )
    return points, stats
