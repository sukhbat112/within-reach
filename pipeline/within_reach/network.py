"""Walking network: OSM streets → compressed, connected, undirected graph.

* Only intersections (and points where edge attributes change) are kept as graph
  nodes; chains of degree-2 nodes are folded into single edges whose polyline is
  kept for snapping and route drawing.
* Only the largest connected component is kept, so every demand point can reach
  every facility (disconnected fragments are usually mapping artefacts).
* Points (buildings, facilities) are *snapped to the nearest point on an edge*, not
  to the nearest node — after compression nodes can be hundreds of metres apart.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass

from .geo import LocalProjection, point_segment, haversine
from .osm import Feature
from .config import edge_flags
from .spatial import Grid

Bbox = tuple[float, float, float, float]


@dataclass
class Snap:
    edge: int
    along: float  # metres from edge.u along the polyline
    perp: float  # straight-line metres from the point to the network


@dataclass
class Graph:
    lon: list[float]
    lat: list[float]
    eu: list[int]
    ev: list[int]
    elen: list[float]
    eflags: list[int]
    egeom: list[list[tuple[float, float]]]  # lon/lat polyline from u to v
    stats: dict[str, float]

    @property
    def n_nodes(self) -> int:
        return len(self.lon)

    @property
    def n_edges(self) -> int:
        return len(self.eu)


def build_graph(highways: list[Feature], extent: Bbox, log=print) -> Graph:
    w, s, e, n = extent

    def inside(p: tuple[float, float]) -> bool:
        return w <= p[0] <= e and s <= p[1] <= n

    coord: dict[int, tuple[float, float]] = {}
    adj: dict[int, dict[int, int]] = {}
    n_segments = 0
    for f in highways:
        fl = edge_flags(f.tags)
        ids, pts = f.node_ids, f.coords
        for i in range(len(ids) - 1):
            a, b = ids[i], ids[i + 1]
            if a == b or not (inside(pts[i]) and inside(pts[i + 1])):
                continue
            coord[a] = pts[i]
            coord[b] = pts[i + 1]
            # parallel segments (e.g. a footway sharing nodes with a road): keep the easier one
            prev = adj.setdefault(a, {}).get(b)
            fl_ab = fl if prev is None else (prev & fl)
            adj[a][b] = fl_ab
            adj.setdefault(b, {})[a] = fl_ab
            n_segments += 1

    # ---- largest connected component ------------------------------------- #
    comp_of: dict[int, int] = {}
    sizes: list[int] = []
    for start in adj:
        if start in comp_of:
            continue
        cid = len(sizes)
        comp_of[start] = cid
        q = deque([start])
        size = 0
        while q:
            u = q.popleft()
            size += 1
            for v in adj[u]:
                if v not in comp_of:
                    comp_of[v] = cid
                    q.append(v)
        sizes.append(size)
    main = max(range(len(sizes)), key=sizes.__getitem__)
    keep_nodes = {u for u, c in comp_of.items() if c == main}
    dropped = len(adj) - len(keep_nodes)

    # ---- compression ------------------------------------------------------ #
    def is_junction(u: int) -> bool:
        nb = adj[u]
        if len(nb) != 2:
            return True
        f1, f2 = nb.values()
        return f1 != f2

    junction = {u for u in keep_nodes if is_junction(u)}
    index: dict[int, int] = {}
    lon: list[float] = []
    lat: list[float] = []

    def node_index(u: int) -> int:
        i = index.get(u)
        if i is None:
            i = index[u] = len(lon)
            lon.append(coord[u][0])
            lat.append(coord[u][1])
        return i

    eu: list[int] = []
    ev: list[int] = []
    elen: list[float] = []
    eflags: list[int] = []
    egeom: list[list[tuple[float, float]]] = []
    seen: set[tuple[int, int]] = set()

    def walk(start: int, nxt: int) -> None:
        fl = adj[start][nxt]
        path = [start, nxt]
        seen.add((start, nxt))
        seen.add((nxt, start))
        prev, cur = start, nxt
        while cur not in junction:
            a, b = adj[cur].keys()
            step = b if a == prev else a
            if (cur, step) in seen:  # closed loop back to start
                break
            seen.add((cur, step))
            seen.add((step, cur))
            path.append(step)
            prev, cur = cur, step
        length = 0.0
        for i in range(len(path) - 1):
            (lo1, la1), (lo2, la2) = coord[path[i]], coord[path[i + 1]]
            length += haversine(la1, lo1, la2, lo2)
        if length <= 0:
            return
        eu.append(node_index(path[0]))
        ev.append(node_index(path[-1]))
        elen.append(length)
        eflags.append(fl)
        egeom.append([coord[p] for p in path])

    for u in junction:
        for v in adj[u]:
            if (u, v) not in seen:
                walk(u, v)
    # pure cycles with no junction at all (e.g. an isolated roundabout-like loop)
    for u in keep_nodes:
        for v in adj[u]:
            if (u, v) not in seen:
                junction.add(u)
                walk(u, v)

    stats = {
        "osm_segments": n_segments,
        "nodes": len(lon),
        "edges": len(eu),
        "km": round(sum(elen) / 1000, 1),
        "dropped_fragment_nodes": dropped,
        "components": len(sizes),
    }
    log(f"  graph: {len(lon):,} nodes / {len(eu):,} edges / {stats['km']:,} km  (dropped {dropped:,} nodes in {len(sizes) - 1:,} fragments)")
    return Graph(lon, lat, eu, ev, elen, eflags, egeom, stats)


class Snapper:
    """Nearest-point-on-network lookup over the graph's edge polylines."""

    def __init__(self, g: Graph, proj: LocalProjection, cell: float = 120.0):
        self.proj = proj
        self.grid = Grid(cell)
        # flat segment arrays
        self.seg_edge: list[int] = []
        self.seg_off: list[float] = []  # metres from edge start at segment start
        self.seg_len: list[float] = []
        self.ax: list[float] = []
        self.ay: list[float] = []
        self.bx: list[float] = []
        self.by: list[float] = []
        self.edge_len = g.elen
        for ei, geom in enumerate(g.egeom):
            pts = [proj.fwd(lo, la) for lo, la in geom]
            plen = sum(math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1)) or 1.0
            scale = g.elen[ei] / plen  # reconcile projected and geodesic length
            off = 0.0
            for i in range(len(pts) - 1):
                (x0, y0), (x1, y1) = pts[i], pts[i + 1]
                sl = math.hypot(x1 - x0, y1 - y0) * scale
                si = len(self.seg_edge)
                self.seg_edge.append(ei)
                self.seg_off.append(off)
                self.seg_len.append(sl)
                self.ax.append(x0)
                self.ay.append(y0)
                self.bx.append(x1)
                self.by.append(y1)
                self.grid.insert(si, min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
                off += sl

    def snap(self, lon: float, lat: float, max_dist: float = 1500.0) -> Snap | None:
        x, y = self.proj.fwd(lon, lat)
        best_d = math.inf
        best_s = -1
        best_t = 0.0
        cell = self.grid.cell
        k = 0
        max_k = math.ceil(max_dist / cell) + 1
        ax, ay, bx, by = self.ax, self.ay, self.bx, self.by
        while k <= max_k:
            for si in self.grid.ring(x, y, k):
                d, t = point_segment(x, y, ax[si], ay[si], bx[si], by[si])
                if d < best_d:
                    best_d, best_s, best_t = d, si, t
            # anything in ring k+1 is at least k*cell away
            if best_s >= 0 and best_d <= k * cell:
                break
            k += 1
        if best_s < 0 or best_d > max_dist:
            return None
        e = self.seg_edge[best_s]
        along = min(self.edge_len[e], self.seg_off[best_s] + best_t * self.seg_len[best_s])
        return Snap(e, along, best_d)
