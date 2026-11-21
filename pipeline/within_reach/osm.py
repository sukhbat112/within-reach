"""Extract the OSM features a city needs from a regional .osm.pbf in three passes.

    1. relations  → the control boundary + multipolygon facilities (which member ways we need)
    2. nodes      → coordinates inside the extent, plus tagged facility nodes
    3. ways       → walkable streets, buildings, landuse, facility outlines, boundary members

Coordinates live in compact sorted arrays (id → lon/lat via binary search), which
keeps memory at ~16 bytes/node instead of ~100 for a dict of tuples.
"""

from __future__ import annotations

import time
from array import array
from bisect import bisect_left
from dataclasses import dataclass, field

from . import pbf
from .config import CATEGORIES, NON_RESIDENTIAL_LANDUSE, City, is_walkable
from .geo import LonLat, assemble_rings

Bbox = tuple[float, float, float, float]  # w, s, e, n


@dataclass
class Feature:
    """A tagged OSM object with resolved geometry."""

    osm_type: str  # node | way | relation
    osm_id: int
    tags: dict[str, str]
    coords: list[LonLat]  # one point for nodes, polyline/ring for ways
    rings: list[list[LonLat]] = field(default_factory=list)  # relations only
    node_ids: list[int] = field(default_factory=list)  # streets only (topology)


@dataclass
class Extract:
    timestamp: str | None
    control_rings: list[list[LonLat]]
    highways: list[Feature]
    buildings: list[Feature]
    landuse: list[Feature]  # non-residential landuse polygons
    facilities: list[tuple[Feature, list[str]]]
    stats: dict[str, int]


class CoordIndex:
    def __init__(self) -> None:
        self.ids = array("q")
        self.lon = array("i")  # 1e-7 degrees
        self.lat = array("i")
        self._sorted = True

    def add(self, nid: int, lon: float, lat: float) -> None:
        if self.ids and nid <= self.ids[-1]:
            self._sorted = False
        self.ids.append(nid)
        self.lon.append(round(lon * 1e7))
        self.lat.append(round(lat * 1e7))

    def finalize(self) -> None:
        if self._sorted:
            return
        order = sorted(range(len(self.ids)), key=self.ids.__getitem__)
        self.ids = array("q", (self.ids[i] for i in order))
        self.lon = array("i", (self.lon[i] for i in order))
        self.lat = array("i", (self.lat[i] for i in order))
        self._sorted = True

    def get(self, nid: int) -> LonLat | None:
        i = bisect_left(self.ids, nid)
        if i < len(self.ids) and self.ids[i] == nid:
            return self.lon[i] * 1e-7, self.lat[i] * 1e-7
        return None

    def __len__(self) -> int:
        return len(self.ids)


def _categories_for(tags: dict[str, str], cats: tuple[str, ...]) -> list[str]:
    return [c for c in cats if CATEGORIES[c].matches(tags)]


def extract(city: City, pbf_path: str, extent: Bbox, log=print) -> Extract:
    t0 = time.time()
    stats: dict[str, int] = {}
    cats = city.categories

    # ---- pass 1: relations ------------------------------------------------ #
    control_rel: pbf.Relation | None = None
    fac_rels: list[tuple[pbf.Relation, list[str]]] = []
    need_ways: set[int] = set()

    def rel_keep(tags: dict[str, str]) -> bool:
        return city.control_boundary.matches(tags) or (tags.get("type") == "multipolygon" and bool(_categories_for(tags, cats)))

    for block in pbf.blocks(pbf_path, {"relation"}):
        for rel in block.relations(keep=rel_keep):
            if city.control_boundary.matches(rel.tags):
                if control_rel is None or len(rel.members) > len(control_rel.members):
                    control_rel = rel
            else:
                fac_rels.append((rel, _categories_for(rel.tags, cats)))
    if control_rel is None:
        raise SystemExit(f"control boundary {city.control_boundary.tags} not found in {pbf_path}")
    boundary_ways = {m.ref for m in control_rel.members if m.type == "way" and m.role in ("outer", "inner", "")}
    need_ways |= boundary_ways
    for rel, _ in fac_rels:
        need_ways |= {m.ref for m in rel.members if m.type == "way"}
    log(f"  relations: boundary r{control_rel.id} ({len(boundary_ways)} ways), {len(fac_rels)} facility multipolygons  [{time.time() - t0:.0f}s]")

    # ---- pass 2: nodes ---------------------------------------------------- #
    w, s, e, n = extent
    lo_w, lo_e, la_s, la_n = w * 1e9, e * 1e9, s * 1e9, n * 1e9
    coords = CoordIndex()
    fac_nodes: list[tuple[Feature, list[str]]] = []

    def in_extent(_nid: int, la: int, lo: int) -> bool:
        return la_s <= la <= la_n and lo_w <= lo <= lo_e

    for block in pbf.blocks(pbf_path, {"node"}):
        for node in block.nodes(want=in_extent):
            coords.add(node.id, node.lon, node.lat)
            if node.tags:
                fc = _categories_for(node.tags, cats)
                if fc:
                    fac_nodes.append((Feature("node", node.id, node.tags, [(node.lon, node.lat)]), fc))
    coords.finalize()
    stats["nodes_in_extent"] = len(coords)
    log(f"  nodes: {len(coords):,} in extent, {len(fac_nodes):,} facility nodes  [{time.time() - t0:.0f}s]")

    # ---- pass 3: ways ----------------------------------------------------- #
    highways: list[Feature] = []
    buildings: list[Feature] = []
    landuse: list[Feature] = []
    fac_ways: list[tuple[Feature, list[str]]] = []
    member_geoms: dict[int, list[LonLat]] = {}

    def way_keep(tags: dict[str, str], wid: int) -> bool:
        return (
            wid in need_ways
            or "building" in tags
            or "highway" in tags
            or tags.get("landuse") in NON_RESIDENTIAL_LANDUSE
            or bool(_categories_for(tags, cats))
        )

    get = coords.get
    for block in pbf.blocks(pbf_path, {"way"}):
        for way in block.ways(keep=way_keep):
            pts = [p for p in map(get, way.refs) if p is not None]
            if len(pts) < 2:
                continue
            if way.id in need_ways:
                member_geoms[way.id] = pts
            tags = way.tags
            closed = way.refs[0] == way.refs[-1] and len(pts) == len(way.refs)
            if "highway" in tags and is_walkable(tags):
                # keep node ids for topology (aligned with coords)
                ids_pts = [(r, p) for r, p in zip(way.refs, map(get, way.refs)) if p is not None]
                highways.append(Feature("way", way.id, tags, [p for _, p in ids_pts], node_ids=[r for r, _ in ids_pts]))
            if "building" in tags and closed and len(pts) >= 4:
                buildings.append(Feature("way", way.id, tags, pts))
            if tags.get("landuse") in NON_RESIDENTIAL_LANDUSE and closed:
                landuse.append(Feature("way", way.id, tags, pts))
            fc = _categories_for(tags, cats)
            if fc:
                fac_ways.append((Feature("way", way.id, tags, pts), fc))
    log(f"  ways: {len(highways):,} walkable, {len(buildings):,} buildings, {len(landuse):,} landuse, {len(fac_ways):,} facility ways  [{time.time() - t0:.0f}s]")

    control_rings = assemble_rings([member_geoms[m.ref] for m in control_rel.members if m.type == "way" and m.ref in member_geoms])
    if not control_rings:
        raise SystemExit("could not assemble the control boundary — is the extent large enough to contain it?")

    fac_rel_feats: list[tuple[Feature, list[str]]] = []
    for rel, fc in fac_rels:
        parts = [member_geoms[m.ref] for m in rel.members if m.type == "way" and m.ref in member_geoms]
        rings = assemble_rings(parts)
        if rings:
            fac_rel_feats.append((Feature("relation", rel.id, rel.tags, rings[0], rings), fc))

    stats.update(
        walkable_ways=len(highways),
        building_ways=len(buildings),
        landuse_polygons=len(landuse),
        facility_candidates=len(fac_nodes) + len(fac_ways) + len(fac_rel_feats),
    )
    return Extract(
        timestamp=pbf.header_timestamp(pbf_path),
        control_rings=control_rings,
        highways=highways,
        buildings=buildings,
        landuse=landuse,
        facilities=fac_nodes + fac_ways + fac_rel_feats,
        stats=stats,
    )
