"""Small geometry toolkit (stdlib only).

Everything works in a *local equirectangular projection* around a reference
latitude: at city scale (tens of km) the distortion is well below 0.5 %, which is
far smaller than the uncertainty of walking-speed assumptions.
"""

from __future__ import annotations

import math
from typing import Iterable, Sequence

R_EARTH = 6_371_008.8  # mean Earth radius (m)

LonLat = tuple[float, float]
Ring = list[LonLat]


def haversine(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R_EARTH * math.asin(min(1.0, math.sqrt(a)))


class LocalProjection:
    """lon/lat (degrees) <-> local metres around (lat0, lon0)."""

    __slots__ = ("lat0", "lon0", "kx", "ky")

    def __init__(self, lat0: float, lon0: float):
        self.lat0 = lat0
        self.lon0 = lon0
        self.ky = math.pi / 180 * R_EARTH
        self.kx = self.ky * math.cos(math.radians(lat0))

    def fwd(self, lon: float, lat: float) -> tuple[float, float]:
        return (lon - self.lon0) * self.kx, (lat - self.lat0) * self.ky

    def inv(self, x: float, y: float) -> LonLat:
        return x / self.kx + self.lon0, y / self.ky + self.lat0


def ring_area_m2(ring: Sequence[LonLat], proj: LocalProjection) -> float:
    """Unsigned shoelace area of a closed or open ring (lon, lat) in m²."""
    n = len(ring)
    if n < 3:
        return 0.0
    pts = [proj.fwd(lon, lat) for lon, lat in ring]
    s = 0.0
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return abs(s) / 2


def ring_centroid(ring: Sequence[LonLat], proj: LocalProjection) -> LonLat:
    """Area-weighted centroid; falls back to the vertex mean for degenerate rings."""
    pts = [proj.fwd(lon, lat) for lon, lat in ring]
    n = len(pts)
    a = cx = cy = 0.0
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        f = x1 * y2 - x2 * y1
        a += f
        cx += (x1 + x2) * f
        cy += (y1 + y2) * f
    if abs(a) < 1e-9:
        mx = sum(p[0] for p in pts) / n
        my = sum(p[1] for p in pts) / n
        return proj.inv(mx, my)
    a *= 0.5
    return proj.inv(cx / (6 * a), cy / (6 * a))


def point_in_ring(lon: float, lat: float, ring: Sequence[LonLat]) -> bool:
    """Even-odd ray casting."""
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > lat) != (yj > lat):
            x_cross = xi + (lat - yi) * (xj - xi) / (yj - yi)
            if lon < x_cross:
                inside = not inside
        j = i
    return inside


class Polygonal:
    """A (multi)polygon made of outer rings and holes, with a bbox pre-check.

    Rings are stored without orientation requirements; membership uses the even-odd
    rule over *all* rings, which handles holes and multipolygons uniformly.
    """

    def __init__(self, rings: Iterable[Ring]):
        self.rings = [r for r in rings if len(r) >= 3]
        lons = [p[0] for r in self.rings for p in r]
        lats = [p[1] for r in self.rings for p in r]
        if not lons:
            raise ValueError("empty polygon")
        self.bbox = (min(lons), min(lats), max(lons), max(lats))
        # ring bboxes for a cheap per-ring reject
        self._rb = [
            (min(p[0] for p in r), min(p[1] for p in r), max(p[0] for p in r), max(p[1] for p in r))
            for r in self.rings
        ]

    def contains(self, lon: float, lat: float) -> bool:
        w, s, e, n = self.bbox
        if lon < w or lon > e or lat < s or lat > n:
            return False
        inside = False
        for ring, (rw, rs, re_, rn) in zip(self.rings, self._rb):
            if rw <= lon <= re_ and rs <= lat <= rn and point_in_ring(lon, lat, ring):
                inside = not inside
        return inside

    def area_m2(self, proj: LocalProjection) -> float:
        # even-odd: outer rings minus holes; assumes holes are inside outers (OSM rule)
        areas = sorted((ring_area_m2(r, proj), r) for r in self.rings)
        total = 0.0
        for a, r in areas:
            lon, lat = r[0]
            # a ring nested inside an odd number of other rings is a hole
            depth = sum(1 for other in self.rings if other is not r and point_in_ring(lon, lat, other))
            total += -a if depth % 2 else a
        return total

    @staticmethod
    def from_bbox(w: float, s: float, e: float, n: float) -> "Polygonal":
        return Polygonal([[(w, s), (e, s), (e, n), (w, n)]])


def point_segment(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> tuple[float, float]:
    """Distance from P to segment AB and the parameter t in [0, 1] of the foot point."""
    dx, dy = bx - ax, by - ay
    ll = dx * dx + dy * dy
    if ll <= 1e-12:
        return math.hypot(px - ax, py - ay), 0.0
    t = ((px - ax) * dx + (py - ay) * dy) / ll
    t = 0.0 if t < 0 else 1.0 if t > 1 else t
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy)), t


def simplify_ring(ring: Sequence[LonLat], tolerance_m: float, proj: LocalProjection) -> Ring:
    """Douglas–Peucker for display geometry (keeps first/last point)."""
    if len(ring) <= 4:
        return list(ring)
    pts = [proj.fwd(lon, lat) for lon, lat in ring]
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        ax, ay = pts[i]
        bx, by = pts[j]
        best, idx = 0.0, -1
        for k in range(i + 1, j):
            d, _ = point_segment(pts[k][0], pts[k][1], ax, ay, bx, by)
            if d > best:
                best, idx = d, k
        if best > tolerance_m and idx > 0:
            keep[idx] = True
            stack.append((i, idx))
            stack.append((idx, j))
    out = [ring[k] for k in range(len(ring)) if keep[k]]
    return out if len(out) >= 4 else list(ring)


def assemble_rings(ways: list[list[LonLat]]) -> list[Ring]:
    """Join open way geometries end-to-end into closed rings (OSM multipolygon rule).

    Unclosable fragments (e.g. clipped at the extract border) are dropped.
    """
    rings: list[Ring] = []
    open_parts: list[list[LonLat]] = []
    for w in ways:
        if len(w) < 2:
            continue
        if w[0] == w[-1] and len(w) >= 4:
            rings.append(list(w))
        else:
            open_parts.append(list(w))

    while open_parts:
        cur = open_parts.pop()
        progress = True
        while cur[0] != cur[-1] and progress:
            progress = False
            for i, part in enumerate(open_parts):
                if part[0] == cur[-1]:
                    cur.extend(part[1:])
                elif part[-1] == cur[-1]:
                    cur.extend(reversed(part[:-1]))
                elif part[-1] == cur[0]:
                    cur[:0] = part[:-1]
                elif part[0] == cur[0]:
                    cur[:0] = list(reversed(part[1:]))
                else:
                    continue
                open_parts.pop(i)
                progress = True
                break
        if cur[0] == cur[-1] and len(cur) >= 4:
            rings.append(cur)
    return rings
