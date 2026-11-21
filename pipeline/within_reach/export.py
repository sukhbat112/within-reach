"""Write the browser payload: compact little-endian binaries + JSON metadata.

graph.bin     'WRG1' | u32 version | u32 nNodes | u32 nEdges
              i32 lon[N] (1e-6°) | i32 lat[N] | u32 u[E] | u32 v[E] | f32 len[E] | u8 nodeFlags[N] | u8 edgeFlags[E]
demand.bin    'WRD1' | u32 version | u32 n | u32 0
              u32 edge[n] | f32 along[n] | f32 perp[n] | f32 pop[n] | i32 lon[n] | i32 lat[n]
geometry.bin  'WRE1' | u32 version | u32 nEdges | u32 nPoints
              u32 offset[E+1] | i32 lon[P] | i32 lat[P]         (edge polylines, for route drawing)
"""

from __future__ import annotations

import json
import os
import struct
from array import array
from typing import Iterable

VERSION = 1


def _arr(code: str, values: Iterable) -> bytes:
    a = array(code, values)
    if struct.pack("=I", 1) != struct.pack("<I", 1):  # pragma: no cover - big-endian hosts
        a.byteswap()
    return a.tobytes()


def write_graph(path: str, lon, lat, eu, ev, elen, node_flags, edge_flags) -> int:
    n, e = len(lon), len(eu)
    with open(path, "wb") as fp:
        fp.write(b"WRG1" + struct.pack("<III", VERSION, n, e))
        fp.write(_arr("i", (round(x * 1e6) for x in lon)))
        fp.write(_arr("i", (round(y * 1e6) for y in lat)))
        fp.write(_arr("I", eu))
        fp.write(_arr("I", ev))
        fp.write(_arr("f", elen))
        fp.write(bytes(node_flags))
        fp.write(bytes(edge_flags))
    return os.path.getsize(path)


def write_demand(path: str, points) -> int:
    with open(path, "wb") as fp:
        fp.write(b"WRD1" + struct.pack("<III", VERSION, len(points), 0))
        fp.write(_arr("I", (p.edge for p in points)))
        fp.write(_arr("f", (p.along for p in points)))
        fp.write(_arr("f", (p.perp for p in points)))
        fp.write(_arr("f", (p.pop for p in points)))
        fp.write(_arr("i", (round(p.lon * 1e6) for p in points)))
        fp.write(_arr("i", (round(p.lat * 1e6) for p in points)))
    return os.path.getsize(path)


def write_geometry(path: str, egeom) -> int:
    offsets = [0]
    for g in egeom:
        offsets.append(offsets[-1] + len(g))
    with open(path, "wb") as fp:
        fp.write(b"WRE1" + struct.pack("<III", VERSION, len(egeom), offsets[-1]))
        fp.write(_arr("I", offsets))
        fp.write(_arr("i", (round(p[0] * 1e6) for g in egeom for p in g)))
        fp.write(_arr("i", (round(p[1] * 1e6) for g in egeom for p in g)))
    return os.path.getsize(path)


def write_json(path: str, obj) -> int:
    with open(path, "w", encoding="utf-8") as fp:
        json.dump(obj, fp, ensure_ascii=False, separators=(",", ":"))
    return os.path.getsize(path)
