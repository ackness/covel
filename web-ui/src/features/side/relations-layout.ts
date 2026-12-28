export type LayoutNode = { id: string };
export type LayoutEdge = { from: string; to: string };
export type NodePlacement = { x: number; y: number; ux: number; uy: number };
type Pt = { x: number; y: number };

const ccw = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
  (cy - ay) * (bx - ax) - (by - ay) * (cx - ax);
const segCross = (a: Pt, b: Pt, c: Pt, d: Pt): boolean => {
  const d1 = ccw(a.x, a.y, b.x, b.y, c.x, c.y), d2 = ccw(a.x, a.y, b.x, b.y, d.x, d.y);
  const d3 = ccw(c.x, c.y, d.x, d.y, a.x, a.y), d4 = ccw(c.x, c.y, d.x, d.y, b.x, b.y);
  return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) && ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
};

function countPairCrossings(pts: readonly Pt[], pairs: readonly [number, number][]): number {
  let c = 0;
  for (let i = 0; i < pairs.length; i++) {
    const [a, b] = pairs[i]!, pa = pts[a]!, pb = pts[b]!;
    for (let j = i + 1; j < pairs.length; j++) {
      const [u, v] = pairs[j]!;
      if (a !== u && a !== v && b !== u && b !== v && segCross(pa, pb, pts[u]!, pts[v]!)) c++;
    }
  }
  return c;
}

/** Counts geometric segment crossings for a positioned relationship graph (ignoring shared endpoints & duplicates). */
export function countGraphCrossings(pos: ReadonlyMap<string, Pt>, edges: readonly LayoutEdge[]): number {
  const ids = [...pos.keys()], idx = new Map(ids.map((id, i) => [id, i])), pts = ids.map((id) => pos.get(id)!);
  const seen = new Set<string>(), pairs: [number, number][] = [];
  for (const e of edges) {
    const a = idx.get(e.from), b = idx.get(e.to);
    if (a === undefined || b === undefined || a === b) continue;
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (!seen.has(key)) (seen.add(key), pairs.push([a, b]));
  }
  return countPairCrossings(pts, pairs);
}

/** Deterministic crossing-minimizing 2D layout: radial wedge trees, 2-opt cyclic ordering, crossing-guarded relaxation, and shelf packing. */
export function computeRelationLayout(
  nodes: readonly LayoutNode[],
  edges: readonly LayoutEdge[],
  expanded: boolean,
): { w: number; h: number; personR: number; pos: Map<string, NodePlacement> } {
  const n = nodes.length, dense = !expanded && n > 6;
  const w = expanded ? 760 : dense ? 480 : 380, h = expanded ? 520 : dense ? 330 : 250;
  const personR = expanded ? 18 : dense ? 12 : 15;
  const pos = new Map<string, NodePlacement>();
  if (n === 0) return { w, h, personR, pos };
  if (n === 1) return (pos.set(nodes[0]!.id, { x: w / 2, y: h / 2, ux: 0, uy: 1 }), { w, h, personR, pos });
  if (n === 2) {
    pos.set(nodes[0]!.id, { x: w * 0.28, y: h / 2, ux: -1, uy: 0 });
    pos.set(nodes[1]!.id, { x: w * 0.72, y: h / 2, ux: 1, uy: 0 });
    return { w, h, personR, pos };
  }

  const idx = new Map(nodes.map((nd, i) => [nd.id, i]));
  const adj: number[][] = Array.from({ length: n }, () => []);
  const edgeSet = new Set<string>(), pairs: [number, number][] = [];
  for (const e of edges) {
    const a = idx.get(e.from), b = idx.get(e.to);
    if (a === undefined || b === undefined || a === b) continue;
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (!edgeSet.has(key)) (edgeSet.add(key), adj[a]!.push(b), adj[b]!.push(a), pairs.push([a, b]));
  }

  const visited = new Uint8Array(n), comps: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const q = [i]; visited[i] = 1;
    for (let head = 0; head < q.length; head++) for (const nb of adj[q[head]!]!) if (!visited[nb]) (visited[nb] = 1, q.push(nb));
    comps.push(q);
  }
  comps.sort((a, b) => b.length - a.length || a[0]! - b[0]!);

  const raw: Pt[] = Array.from({ length: n }, () => ({ x: 0, y: 0 }));
  const boxes: { comp: number[]; minX: number; minY: number; bw: number; bh: number }[] = [];
  for (const comp of comps) {
    const k = comp.length, inComp = new Set(comp), cEdges = pairs.filter(([a, b]) => inComp.has(a) && inComp.has(b));
    if (k === 1) {
      raw[comp[0]!] = { x: 0, y: 0 };
    } else if (k === 2) {
      raw[comp[0]!] = { x: -0.75, y: 0 }; raw[comp[1]!] = { x: 0.75, y: 0 };
    } else if (cEdges.length === k - 1) {
      // Tree: center-rooted radial wedge embedding (mathematically guaranteed 0 crossings).
      let root = comp[0]!, bestEcc = Infinity, bestDeg = -1;
      for (const s of comp) {
        const dist = new Map<number, number>([[s, 0]]), q = [s];
        let ecc = 0;
        for (let hi = 0; hi < q.length; hi++) {
          const u = q[hi]!, d = dist.get(u)!;
          if (d > ecc) ecc = d;
          for (const v of adj[u]!) if (!dist.has(v)) (dist.set(v, d + 1), q.push(v));
        }
        if (ecc < bestEcc || (ecc === bestEcc && adj[s]!.length > bestDeg)) (root = s, bestEcc = ecc, bestDeg = adj[s]!.length);
      }
      const kids = new Map<number, number[]>(), wt = new Map<number, number>();
      const build = (u: number, p: number): number => {
        const ch = adj[u]!.filter((v) => v !== p); kids.set(u, ch);
        const sum = ch.length === 0 ? 1 : ch.reduce((acc, v) => acc + build(v, u), 0);
        wt.set(u, sum); return sum;
      };
      build(root, -1);
      const place = (u: number, depth: number, a0: number, a1: number) => {
        const mid = (a0 + a1) / 2, ch = kids.get(u)!, total = ch.reduce((s, v) => s + wt.get(v)!, 0) || 1;
        raw[u] = depth === 0 ? { x: 0, y: 0 } : { x: Math.cos(mid) * depth * 1.25, y: Math.sin(mid) * depth };
        let cur = a0;
        for (const v of ch) { const span = ((a1 - a0) * wt.get(v)!) / total; place(v, depth + 1, cur, cur + span); cur += span; }
      };
      place(root, 0, -Math.PI, Math.PI);
    } else {
      // Cyclic component: DFS hub seed + 2-opt circular crossing minimization.
      const start = [...comp].sort((a, b) => adj[b]!.length - adj[a]!.length || a - b)[0]!;
      const vis = new Set<number>(), order: number[] = [];
      const dfs = (u: number) => {
        vis.add(u); order.push(u);
        for (const v of [...adj[u]!].sort((a, b) => adj[b]!.length - adj[a]!.length || a - b)) if (!vis.has(v)) dfs(v);
      };
      dfs(start);
      const rank = new Int32Array(n);
      const score = () => {
        for (let i = 0; i < k; i++) rank[order[i]!] = i;
        let cross = 0, chord = 0;
        for (let i = 0; i < cEdges.length; i++) {
          let a = rank[cEdges[i]![0]]!, b = rank[cEdges[i]![1]]!; if (a > b) [a, b] = [b, a];
          chord += Math.min(b - a, k - (b - a));
          for (let j = i + 1; j < cEdges.length; j++) {
            let c = rank[cEdges[j]![0]]!, d = rank[cEdges[j]![1]]!; if (c > d) [c, d] = [d, c];
            if (a !== c && a !== d && b !== c && b !== d && ((a < c && c < b && b < d) || (c < a && a < d && d < b))) cross++;
          }
        }
        return cross * 10_000 + chord;
      };
      let best = score();
      for (let pass = 0; pass < 8; pass++) {
        let improved = false;
        for (let i = 0; i < k; i++) for (let j = i + 1; j < k; j++) {
          [order[i], order[j]] = [order[j]!, order[i]!];
          const sc = score();
          if (sc < best) (best = sc, improved = true); else [order[i], order[j]] = [order[j]!, order[i]!];
        }
        if (!improved) break;
      }
      const r = Math.max(1, (k / (2 * Math.PI)) * 1.4);
      for (let i = 0; i < k; i++) { const ang = -Math.PI / 2 + (2 * Math.PI * i) / k; raw[order[i]!] = { x: Math.cos(ang) * r * 1.25, y: Math.sin(ang) * r }; }
    }

    if (k >= 3) {
      let curCross = countPairCrossings(raw, cEdges);
      for (let it = 0; it < 30; it++) {
        const step = 0.25 * (1 - it / 35);
        for (const u of comp) {
          const pu = raw[u]!; let fx = 0, fy = 0;
          for (const v of comp) if (u !== v) {
            const dx = (pu.x - raw[v]!.x) / 1.35, dy = pu.y - raw[v]!.y, rep = 0.45 / (dx * dx + dy * dy + 0.04);
            fx += dx * rep * 1.35; fy += dy * rep;
          }
          for (const v of adj[u]!) {
            const dx = raw[v]!.x - pu.x, dy = raw[v]!.y - pu.y, d = Math.hypot(dx, dy) || 0.01, att = (d - 1.15) * 0.18;
            fx += (dx / d) * att; fy += (dy / d) * att;
          }
          const mag = Math.hypot(fx, fy); if (mag < 1e-4) continue;
          const cap = Math.min(mag, step), ox = pu.x, oy = pu.y;
          pu.x += (fx / mag) * cap; pu.y += (fy / mag) * cap;
          const nextCross = countPairCrossings(raw, cEdges);
          if (nextCross > curCross) (pu.x = ox, pu.y = oy); else curCross = nextCross;
        }
      }
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const u of comp) { const p = raw[u]!; minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
    boxes.push({ comp, minX, minY, bw: maxX - minX + 1.2, bh: maxY - minY + 1.1 });
  }

  const totalArea = boxes.reduce((s, b) => s + (b.bw + 0.7) * (b.bh + 0.8), 0);
  const maxRowW = boxes.length <= 2 ? Infinity : Math.max(boxes[0]!.bw, Math.sqrt(totalArea * (w / h)));
  let cx = 0, cy = 0, rowH = 0;
  for (const b of boxes) {
    if (cx > 0 && cx + b.bw > maxRowW) (cx = 0, cy += rowH + 0.8, rowH = 0);
    const dx = cx - b.minX + 0.6, dy = cy - b.minY + 0.55;
    for (const u of b.comp) (raw[u]!.x += dx, raw[u]!.y += dy);
    cx += b.bw + 0.7; rowH = Math.max(rowH, b.bh);
  }
  const padX = w * 0.17, padY = h * 0.16;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of raw) (minX = Math.min(minX, p.x), maxX = Math.max(maxX, p.x), minY = Math.min(minY, p.y), maxY = Math.max(maxY, p.y));
  const spanX = maxX - minX, spanY = maxY - minY;
  const s = spanX < 1e-3 && spanY < 1e-3 ? 1 : Math.min(spanX > 1e-3 ? (w - 2 * padX) / spanX : Infinity, spanY > 1e-3 ? (h - 2 * padY) / spanY : Infinity);
  const ox = spanX < 1e-3 ? w / 2 - minX : (w - spanX * s) / 2 - minX * s, oy = spanY < 1e-3 ? h / 2 - minY : (h - spanY * s) / 2 - minY * s;
  const finalPts = raw.map((p) => ({ x: spanX < 1e-3 ? w / 2 : p.x * s + ox, y: spanY < 1e-3 ? h / 2 : p.y * s + oy }));
  for (let i = 0; i < n; i++) {
    const p = finalPts[i]!; let ax = 0, ay = 0;
    for (const nb of adj[i]!) { const dx = p.x - finalPts[nb]!.x, dy = p.y - finalPts[nb]!.y, d = Math.hypot(dx, dy) || 1; ax += dx / d; ay += dy / d; }
    const mag = Math.hypot(ax, ay);
    pos.set(nodes[i]!.id, { x: p.x, y: p.y, ux: mag > 0.25 ? ax / mag : 0, uy: mag > 0.25 ? ay / mag : 1 });
  }
  return { w, h, personR, pos };
}
