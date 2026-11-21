"""Unit tests for the stdlib pipeline.  Run:  python -m unittest discover -s tests"""

from __future__ import annotations

import os
import struct
import sys
import tempfile
import unittest
import zlib

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from within_reach import pbf  # noqa: E402
from within_reach.build import clip_ring  # noqa: E402
from within_reach.config import CATEGORIES, CITIES, edge_flags, is_walkable  # noqa: E402
from within_reach.geo import LocalProjection, Polygonal, assemble_rings, ring_area_m2  # noqa: E402
from within_reach.network import Snapper, build_graph  # noqa: E402
from within_reach.osm import Feature  # noqa: E402
from within_reach.population import building_weight, parse_levels  # noqa: E402

# --------------------------------------------------------------------------- #
# a tiny protobuf / PBF *writer*, just enough to round-trip through the reader
# --------------------------------------------------------------------------- #


def varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def zz(n: int) -> int:
    return (n << 1) ^ (n >> 63)


def field(num: int, payload: bytes | int, wire: int | None = None) -> bytes:
    if isinstance(payload, int):
        return varint(num << 3 | 0) + varint(payload)
    return varint(num << 3 | 2) + varint(len(payload)) + payload


def packed(vals, signed_delta=False) -> bytes:
    out = bytearray()
    prev = 0
    for v in vals:
        if signed_delta:
            out += varint(zz(v - prev))
            prev = v
        else:
            out += varint(v)
    return bytes(out)


def write_pbf(path: str, strings: list[str], nodes, ways, relations, timestamp: int | None = None) -> None:
    st = b"".join(field(1, s.encode()) for s in strings)
    idx = {s: i for i, s in enumerate(strings)}

    def block(group: bytes) -> bytes:
        return field(1, st) + field(2, group)

    # dense nodes: (id, lat, lon, tags)
    kv: list[int] = []
    for _, _, _, tags in nodes:
        for k, v in tags.items():
            kv += [idx[k], idx[v]]
        kv.append(0)
    dense = (
        field(1, packed([n[0] for n in nodes], True))
        + field(8, packed([round(n[1] * 1e7) for n in nodes], True))
        + field(9, packed([round(n[2] * 1e7) for n in nodes], True))
        + field(10, packed(kv))
    )
    blocks = [block(field(2, dense))]
    wg = b""
    for wid, tags, refs in ways:
        wg += field(3, field(1, wid) + field(2, packed([idx[k] for k in tags])) + field(3, packed([idx[v] for v in tags.values()])) + field(8, packed(refs, True)))
    blocks.append(block(wg))
    rg = b""
    for rid, tags, members in relations:
        rg += field(
            4,
            field(1, rid)
            + field(2, packed([idx[k] for k in tags]))
            + field(3, packed([idx[v] for v in tags.values()]))
            + field(8, packed([idx[m[2]] for m in members]))
            + field(9, packed([m[1] for m in members], True))
            + field(10, packed([{"node": 0, "way": 1, "relation": 2}[m[0]] for m in members])),
        )
    blocks.append(block(rg))

    with open(path, "wb") as fp:
        def blob(kind: str, raw: bytes, compress: bool) -> None:
            body = field(2, len(raw)) + field(3, zlib.compress(raw)) if compress else field(1, raw)
            header = field(1, kind.encode()) + field(3, len(body))
            fp.write(struct.pack(">I", len(header)) + header + body)

        hb = field(4, b"OsmSchema-V0.6") + (field(32, timestamp) if timestamp else b"")
        blob("OSMHeader", hb, False)
        for i, b in enumerate(blocks):
            blob("OSMData", b + field(17, 100), compress=i % 2 == 0)


class PbfRoundTrip(unittest.TestCase):
    def test_nodes_ways_relations(self):
        strings = ["", "amenity", "clinic", "highway", "footway", "type", "multipolygon", "outer", "name", "Ōkura"]
        nodes = [(10, 35.65, 139.55, {}), (11, 35.651, 139.551, {"amenity": "clinic", "name": "Ōkura"}), (15, -12.5, -77.25, {})]
        ways = [(100, {"highway": "footway"}, [10, 11, 15])]
        rels = [(900, {"type": "multipolygon"}, [("way", 100, "outer"), ("node", 11, "")])]
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "t.osm.pbf")
            write_pbf(p, strings, nodes, ways, rels, timestamp=1_700_000_000)
            self.assertEqual(pbf.header_timestamp(p), "2023-11-14T22:13:20Z")
            got = [n for b in pbf.blocks(p, {"node"}) for n in b.nodes()]
            self.assertEqual([n.id for n in got], [10, 11, 15])
            self.assertAlmostEqual(got[2].lat, -12.5, places=6)
            self.assertAlmostEqual(got[2].lon, -77.25, places=6)
            self.assertEqual(got[1].tags, {"amenity": "clinic", "name": "Ōkura"})
            tagged = [n.id for b in pbf.blocks(p) for n in b.nodes(tagged_only=True)]
            self.assertEqual(tagged, [11])
            w = [w for b in pbf.blocks(p, {"way"}) for w in b.ways()]
            self.assertEqual((w[0].id, w[0].refs, w[0].tags), (100, [10, 11, 15], {"highway": "footway"}))
            skipped = [w for b in pbf.blocks(p, {"way"}) for w in b.ways(keep=lambda t, i: "building" in t)]
            self.assertEqual(skipped, [])
            r = [r for b in pbf.blocks(p, {"relation"}) for r in b.relations()]
            self.assertEqual([(m.type, m.ref, m.role) for m in r[0].members], [("way", 100, "outer"), ("node", 11, "")])


# --------------------------------------------------------------------------- #
class Geometry(unittest.TestCase):
    proj = LocalProjection(35.65, 139.55)

    def square(self, x0, y0, s):
        pts = [(x0, y0), (x0 + s, y0), (x0 + s, y0 + s), (x0, y0 + s), (x0, y0)]
        return [self.proj.inv(x, y) for x, y in pts]

    def test_area(self):
        self.assertAlmostEqual(ring_area_m2(self.square(0, 0, 100), self.proj), 10_000, delta=1)

    def test_polygon_with_hole(self):
        poly = Polygonal([self.square(0, 0, 100), self.square(25, 25, 50)])
        inside = self.proj.inv(10, 10)
        hole = self.proj.inv(50, 50)
        self.assertTrue(poly.contains(*inside))
        self.assertFalse(poly.contains(*hole))
        self.assertAlmostEqual(poly.area_m2(self.proj), 10_000 - 2_500, delta=2)

    def test_assemble_rings_from_unordered_reversed_parts(self):
        a, b, c, d = (0, 0), (1, 0), (1, 1), (0, 1)
        rings = assemble_rings([[a, b], [c, b], [c, d, a]])
        self.assertEqual(len(rings), 1)
        self.assertEqual(rings[0][0], rings[0][-1])
        self.assertEqual(len(rings[0]), 5)

    def test_clip_ring_to_window(self):
        ring = [(0, 0), (10, 0), (10, 10), (0, 10), (0, 0)]
        clipped = clip_ring(ring, 5, -1, 20, 20)
        xs = sorted({p[0] for p in clipped})
        self.assertEqual(xs, [5, 10])
        self.assertIsNone(clip_ring(ring, 20, 20, 30, 30))


# --------------------------------------------------------------------------- #
class Network(unittest.TestCase):
    proj = LocalProjection(35.65, 139.55)

    def way(self, wid, ids, xys, **tags):
        return Feature("way", wid, {"highway": "residential", **tags}, [self.proj.inv(x, y) for x, y in xys], node_ids=ids)

    def test_compression_components_and_snapping(self):
        # a straight 400 m street (5 nodes) with a side street from its middle, plus a
        # disconnected 2-node fragment that must be dropped
        main = self.way(1, [1, 2, 3, 4, 5], [(0, 0), (100, 0), (200, 0), (300, 0), (400, 0)])
        side = self.way(2, [3, 6], [(200, 0), (200, 150)], highway="steps")
        frag = self.way(3, [7, 8], [(1000, 1000), (1050, 1000)])
        w, s = self.proj.inv(-50, -50)
        e, n = self.proj.inv(1200, 1200)
        g = build_graph([main, side, frag], (w, s, e, n), log=lambda *_: None)
        self.assertEqual(g.n_nodes, 4)  # endpoints 1, 5, 6 and junction 3
        self.assertEqual(g.n_edges, 3)
        self.assertAlmostEqual(sum(g.elen), 550, delta=1.5)
        self.assertEqual(sorted(g.eflags), [0, 0, 1])  # the steps edge is flagged
        sn = Snapper(g, self.proj).snap(*self.proj.inv(60, 20))
        e0 = sn.edge
        self.assertAlmostEqual(sn.perp, 20, delta=0.5)
        # along is measured from the edge's u end: 60 m from node 1 or 140 m from node 3
        self.assertTrue(abs(sn.along - 60) < 1 or abs(sn.along - 140) < 1, sn.along)
        self.assertAlmostEqual(g.elen[e0], 200, delta=1)

    def test_walkable_rules(self):
        self.assertTrue(is_walkable({"highway": "footway"}))
        self.assertFalse(is_walkable({"highway": "motorway"}))
        self.assertFalse(is_walkable({"highway": "service", "access": "private"}))
        self.assertTrue(is_walkable({"highway": "service", "access": "private", "foot": "yes"}))
        self.assertFalse(is_walkable({"highway": "trunk", "sidewalk": "no"}))
        self.assertEqual(edge_flags({"highway": "track"}), 2)


# --------------------------------------------------------------------------- #
class Population(unittest.TestCase):
    proj = LocalProjection(47.92, 106.92)
    ub = CITIES["ulaanbaatar"]

    def bldg(self, size_m, **tags):
        pts = [(0, 0), (size_m, 0), (size_m, size_m), (0, size_m), (0, 0)]
        return Feature("way", 1, {"building": "yes", **tags}, [self.proj.inv(x, y) for x, y in pts])

    def w(self, f):
        from collections import Counter

        return building_weight(f, self.ub, self.proj, None, Counter())[0]

    def test_dwelling_model(self):
        self.assertEqual(self.w(self.bldg(5.5, building="ger")), 1.0)  # ~30 m² ger = one household
        self.assertEqual(self.w(self.bldg(9, building="house")), 1.0)
        self.assertEqual(self.w(self.bldg(5)), self.ub.levels.outbuilding_households)  # 25 m² shed
        block = self.bldg(20, building="apartments", **{"building:levels": "9"})  # 400 m² × 9
        self.assertAlmostEqual(self.w(block), 400 * 9 / self.ub.levels.dwelling_m2, delta=2)
        self.assertEqual(self.w(self.bldg(20, shop="supermarket")), 0.0)
        self.assertEqual(self.w(self.bldg(20, building="school")), 0.0)
        # an untagged large footprint counts only partly as housing
        untagged = self.w(self.bldg(30))
        tagged = self.w(self.bldg(30, building="apartments"))
        self.assertLess(untagged, tagged)

    def test_parse_levels(self):
        self.assertEqual(parse_levels("5"), 5)
        self.assertEqual(parse_levels("3;4"), 4)
        self.assertIsNone(parse_levels("0"))
        self.assertIsNone(parse_levels("many"))


class Categories(unittest.TestCase):
    def test_rules(self):
        self.assertTrue(CATEGORIES["clinic"].matches({"amenity": "doctors"}))
        self.assertFalse(CATEGORIES["clinic"].matches({"amenity": "dentist"}))
        self.assertFalse(CATEGORIES["clinic"].matches({"healthcare": "clinic", "amenity": "veterinary"}))
        self.assertTrue(CATEGORIES["pharmacy"].matches({"shop": "chemist"}))
        self.assertTrue(CATEGORIES["water"].matches({"name": "Ус түгээх байр 12"}))
        self.assertFalse(CATEGORIES["school"].matches({"amenity": "school", "school": "driving"}))


if __name__ == "__main__":
    unittest.main()
