import type { Graph } from "./data";

/** Binary min-heap of (key, value) with lazy deletion — the caller skips stale pops. */
export class MinHeap {
  keys: Float64Array;
  vals: Int32Array;
  size = 0;

  constructor(capacity = 1024) {
    this.keys = new Float64Array(capacity);
    this.vals = new Int32Array(capacity);
  }

  clear() {
    this.size = 0;
  }

  push(key: number, val: number) {
    if (this.size === this.keys.length) {
      const k = new Float64Array(this.size * 2);
      k.set(this.keys);
      const v = new Int32Array(this.size * 2);
      v.set(this.vals);
      this.keys = k;
      this.vals = v;
    }
    let i = this.size++;
    const keys = this.keys;
    const vals = this.vals;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p];
      vals[i] = vals[p];
      i = p;
    }
    keys[i] = key;
    vals[i] = val;
  }

  /** Pops the minimum; returns its value. The popped key is in `lastKey`. */
  lastKey = 0;
  pop(): number {
    const keys = this.keys;
    const vals = this.vals;
    const topVal = vals[0];
    this.lastKey = keys[0];
    const n = --this.size;
    if (n > 0) {
      const k = keys[n];
      const v = vals[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= k) break;
        keys[i] = keys[c];
        vals[i] = vals[c];
        i = c;
      }
      keys[i] = k;
      vals[i] = v;
    }
    return topVal;
  }
}

/**
 * Multi-source Dijkstra over the undirected walking graph.
 *
 * Distances are "effective metres": edge length × profile factor (stairs are slower,
 * avoided edges are Infinity). A generation counter makes each run O(visited), not O(n):
 * nodes not touched in the current run read as Infinity without clearing arrays.
 */
export class Router {
  readonly g: Graph;
  weight: Float32Array;
  dist: Float64Array;
  stamp: Uint32Array;
  pred: Int32Array; // edge used to reach the node (-1 for seeds)
  origin: Int32Array; // seed index that reached the node
  settled: Uint32Array; // nodes in settle order
  nSettled = 0;
  private gen = 0;
  private heap = new MinHeap(4096);

  constructor(g: Graph, weight: Float32Array) {
    this.g = g;
    this.weight = weight;
    this.dist = new Float64Array(g.n);
    this.stamp = new Uint32Array(g.n);
    this.pred = new Int32Array(g.n);
    this.origin = new Int32Array(g.n);
    this.settled = new Uint32Array(g.n);
  }

  d(node: number): number {
    return this.stamp[node] === this.gen ? this.dist[node] : Infinity;
  }

  /** seeds: node ids with starting distances. Stops expanding beyond maxDist. */
  run(seedNodes: ArrayLike<number>, seedDist: ArrayLike<number>, maxDist = Infinity): void {
    const gen = ++this.gen;
    const { adjStart, adjTo, adjEdge } = this.g;
    const { dist, stamp, pred, origin, settled, weight } = this;
    const heap = this.heap;
    heap.clear();
    this.nSettled = 0;
    for (let s = 0; s < seedNodes.length; s++) {
      const u = seedNodes[s];
      const d0 = seedDist[s];
      if (!(d0 <= maxDist)) continue;
      if (stamp[u] !== gen || d0 < dist[u]) {
        stamp[u] = gen;
        dist[u] = d0;
        pred[u] = -1;
        origin[u] = s;
        heap.push(d0, u);
      }
    }
    let nSettled = 0;
    while (heap.size > 0) {
      const u = heap.pop();
      const du = heap.lastKey;
      if (du > dist[u]) continue; // stale entry
      settled[nSettled++] = u;
      const ou = origin[u];
      for (let k = adjStart[u], end = adjStart[u + 1]; k < end; k++) {
        const e = adjEdge[k];
        const nd = du + weight[e];
        if (nd > maxDist || nd === Infinity) continue; // avoided edges carry Infinity
        const v = adjTo[k];
        if (stamp[v] !== gen || nd < dist[v]) {
          stamp[v] = gen;
          dist[v] = nd;
          pred[v] = e;
          origin[v] = ou;
          heap.push(nd, v);
        }
      }
    }
    this.nSettled = nSettled;
  }
}
