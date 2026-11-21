"""Spatial indexes in projected metres: a uniform grid for segments/boxes and a
grid-accelerated point-in-polygon test for large boundaries."""

from __future__ import annotations

import math
from collections import defaultdict
from typing import Iterator

from .geo import LocalProjection, Polygonal


class Grid:
    """Uniform grid bucketing arbitrary items by their bounding box (projected metres)."""

    def __init__(self, cell: float):
        self.cell = cell
        self.cells: dict[tuple[int, int], list[int]] = defaultdict(list)

    def insert(self, item: int, x0: float, y0: float, x1: float, y1: float) -> None:
        c = self.cell
        for gx in range(math.floor(x0 / c), math.floor(x1 / c) + 1):
            for gy in range(math.floor(y0 / c), math.floor(y1 / c) + 1):
                self.cells[(gx, gy)].append(item)

    def ring(self, x: float, y: float, k: int) -> Iterator[int]:
        """Items in the square ring of cells at Chebyshev distance k around (x, y)."""
        c = self.cell
        cx, cy = math.floor(x / c), math.floor(y / c)
        cells = self.cells
        if k == 0:
            yield from cells.get((cx, cy), ())
            return
        for gx in range(cx - k, cx + k + 1):
            yield from cells.get((gx, cy - k), ())
            yield from cells.get((gx, cy + k), ())
        for gy in range(cy - k + 1, cy + k):
            yield from cells.get((cx - k, gy), ())
            yield from cells.get((cx + k, gy), ())

    def near(self, x: float, y: float, r: float) -> set[int]:
        out: set[int] = set()
        for k in range(0, math.ceil(r / self.cell) + 1):
            out.update(self.ring(x, y, k))
        return out


class FastPolygon:
    """Point-in-polygon with a coarse raster: cells not crossed by any edge are
    answered from a cached centre test; only edge cells fall back to ray casting."""

    def __init__(self, poly: Polygonal, n: int = 256):
        self.poly = poly
        w, s, e, nn = poly.bbox
        self.w, self.s = w, s
        self.dx = max((e - w) / n, 1e-9)
        self.dy = max((nn - s) / n, 1e-9)
        self.n = n
        touched = set()
        for ring in poly.rings:
            for i in range(len(ring)):
                ax, ay = ring[i]
                bx, by = ring[(i + 1) % len(ring)]
                for gx in range(self._gx(min(ax, bx)), self._gx(max(ax, bx)) + 1):
                    for gy in range(self._gy(min(ay, by)), self._gy(max(ay, by)) + 1):
                        touched.add((gx, gy))
        self.touched = touched
        self.cache: dict[tuple[int, int], bool] = {}

    def _gx(self, lon: float) -> int:
        return min(self.n - 1, max(0, int((lon - self.w) / self.dx)))

    def _gy(self, lat: float) -> int:
        return min(self.n - 1, max(0, int((lat - self.s) / self.dy)))

    def contains(self, lon: float, lat: float) -> bool:
        w, s, e, n = self.poly.bbox
        if lon < w or lon > e or lat < s or lat > n:
            return False
        key = (self._gx(lon), self._gy(lat))
        if key in self.touched:
            return self.poly.contains(lon, lat)
        v = self.cache.get(key)
        if v is None:
            cx = self.w + (key[0] + 0.5) * self.dx
            cy = self.s + (key[1] + 0.5) * self.dy
            v = self.cache[key] = self.poly.contains(cx, cy)
        return v


class PolygonSet:
    """Membership test against many small polygons (landuse, campuses)."""

    def __init__(self, polys: list[Polygonal], proj: LocalProjection, cell: float = 250.0):
        self.polys = polys
        self.proj = proj
        self.grid = Grid(cell)
        for i, p in enumerate(polys):
            w, s, e, n = p.bbox
            x0, y0 = proj.fwd(w, s)
            x1, y1 = proj.fwd(e, n)
            self.grid.insert(i, x0, y0, x1, y1)

    def contains(self, lon: float, lat: float) -> bool:
        x, y = self.proj.fwd(lon, lat)
        for i in self.grid.ring(x, y, 0):
            if self.polys[i].contains(lon, lat):
                return True
        return False
