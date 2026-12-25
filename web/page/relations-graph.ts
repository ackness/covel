import { el } from "./dom.ts";

export type RelationNode = { id: string; name: string; kind: "person" | "faction"; about?: string };
export type RelationEdge = {
  from: string;
  to: string;
  label: string;
  attitude: "ally" | "friendly" | "neutral" | "tense" | "hostile";
  mutual: boolean;
  note?: string;
};
export type RelationsGraphData = { nodes: RelationNode[]; edges: RelationEdge[] };

const SVG_NS = "http://www.w3.org/2000/svg";
const ATTITUDES: readonly RelationEdge["attitude"][] = ["ally", "friendly", "neutral", "tense", "hostile"];
const W = 360;
const H = 224;
let nextUid = 0;

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  ...children: (Node | string)[]
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  node.append(...children);
  return node;
}

function trimLabel(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}\u2026`;
}

function layout(nodes: RelationNode[]): Map<string, { x: number; y: number }> {
  const pos = new Map<string, { x: number; y: number }>();
  const n = nodes.length;
  if (n === 1) return pos.set(nodes[0]!.id, { x: W / 2, y: H / 2 - 6 });
  if (n === 2) {
    pos.set(nodes[0]!.id, { x: 92, y: H / 2 - 6 });
    pos.set(nodes[1]!.id, { x: W - 92, y: H / 2 - 6 });
    return pos;
  }
  const rx = 122;
  const ry = n > 8 ? 78 : 72;
  const cy = 102;
  for (let i = 0; i < n; i++) {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / n;
    pos.set(nodes[i]!.id, { x: W / 2 + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) });
  }
  return pos;
}

/** Draws a responsive, dependency-free SVG network of people and factions. */
export function drawRelationsGraph(data: RelationsGraphData, title: string): HTMLElement {
  const uid = ++nextUid;
  const pos = layout(data.nodes);
  const byId = new Map(data.nodes.map((node) => [node.id, node]));
  const compact = data.nodes.length > 8;
  const personR = compact ? 13 : 16;

  const defs = svgEl("defs");
  for (const attitude of ATTITUDES) {
    defs.append(
      svgEl(
        "marker",
        {
          id: `rel-arrow-${attitude}-${uid}`,
          viewBox: "0 0 8 8",
          refX: 7,
          refY: 4,
          markerWidth: 6,
          markerHeight: 6,
          orient: "auto",
        },
        svgEl("path", { d: "M 0 1 L 7 4 L 0 7 z", class: `rel-arrow rel-arrow--${attitude}` }),
      ),
    );
  }

  const edgesLayer = svgEl("g", { class: "rel-edges" });
  const nodesLayer = svgEl("g", { class: "rel-nodes" });
  const edgeEls: { el: SVGGElement; from: string; to: string }[] = [];
  const nodeEls: { el: SVGGElement; id: string }[] = [];

  for (const edge of data.edges) {
    const a = pos.get(edge.from);
    const b = pos.get(edge.to);
    const fromNode = byId.get(edge.from);
    const toNode = byId.get(edge.to);
    if (!a || !b || !fromNode || !toNode) continue;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy) || 1;
    const ux = dx / dist;
    const uy = dy / dist;
    const rawStart = fromNode.kind === "faction" ? 21 : personR + 3;
    const rawEnd = (toNode.kind === "faction" ? 21 : personR + 3) + (edge.mutual ? 0 : 3);
    const maxPad = Math.max(0, dist - 6);
    const padSum = rawStart + rawEnd;
    const scale = padSum > maxPad && padSum > 0 ? maxPad / padSum : 1;
    const startPad = rawStart * scale;
    const endPad = rawEnd * scale;
    const sx = a.x + ux * startPad;
    const sy = a.y + uy * startPad;
    const ex = b.x - ux * endPad;
    const ey = b.y - uy * endPad;

    const hasOpposite = !edge.mutual && data.edges.some((o) => !o.mutual && o.from === edge.to && o.to === edge.from);
    const bend = hasOpposite ? 24 : 0;
    const cx = (sx + ex) / 2 - uy * bend;
    const cy = (sy + ey) / 2 + ux * bend;
    const mx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
    const my = 0.25 * sy + 0.5 * cy + 0.25 * ey;
    const d = bend ? `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}` : `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}`;

    const pathAttrs: Record<string, string | number> = { d, class: `rel-edge-line rel-edge--${edge.attitude}` };
    if (!edge.mutual) pathAttrs["marker-end"] = `url(#rel-arrow-${edge.attitude}-${uid})`;

    const shortLabel = trimLabel(edge.label, 12);
    const labelW = Array.from(shortLabel).reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 9.5 : 5.6), 0);
    const pillW = Math.min(96, Math.max(30, labelW + 12));
    const tip = `${fromNode.name} ${edge.mutual ? "\u2194" : "\u2192"} ${toNode.name}: ${edge.label}${edge.note ? ` \u2014 ${edge.note}` : ""}`;
    const group = svgEl(
      "g",
      { class: "rel-edge", "data-from": edge.from, "data-to": edge.to, "data-attitude": edge.attitude },
      svgEl("title", {}, tip),
      svgEl("path", pathAttrs),
      svgEl("rect", {
        x: (mx - pillW / 2).toFixed(1),
        y: (my - 8).toFixed(1),
        width: pillW.toFixed(1),
        height: 16,
        rx: 4,
        class: "rel-edge-pill",
      }),
      svgEl("text", { x: mx.toFixed(1), y: (my + 3).toFixed(1), "text-anchor": "middle", class: "rel-edge-label" }, shortLabel),
    );
    edgesLayer.append(group);
    edgeEls.push({ el: group, from: edge.from, to: edge.to });
  }

  let focused: string | undefined;
  function setFocus(id: string | undefined): void {
    focused = focused === id ? undefined : id;
    const connected = new Set<string>(focused ? [focused] : []);
    for (const item of edgeEls) {
      const hit = focused !== undefined && (item.from === focused || item.to === focused);
      if (hit) {
        connected.add(item.from);
        connected.add(item.to);
      }
      item.el.classList.toggle("is-focus", hit);
      item.el.classList.toggle("is-dim", focused !== undefined && !hit);
    }
    for (const item of nodeEls) {
      const hit = focused !== undefined && connected.has(item.id);
      item.el.classList.toggle("is-focus", item.id === focused);
      item.el.classList.toggle("is-dim", focused !== undefined && !hit);
    }
  }

  for (const node of data.nodes) {
    const p = pos.get(node.id)!;
    const tip = node.about ? `${node.name} \u2014 ${node.about}` : node.name;
    const shape =
      node.kind === "faction"
        ? svgEl("rect", { x: -18, y: -13, width: 36, height: 26, rx: 6, class: "rel-shape rel-shape--faction" })
        : svgEl("circle", { r: personR, class: "rel-shape rel-shape--person" });
    const glyph =
      node.kind === "faction"
        ? svgEl("path", { d: "M -5 -5 H 5 V 0 C 5 3.5 0 6 0 6 C 0 6 -5 3.5 -5 0 Z", class: "rel-glyph" })
        : svgEl(
            "g",
            { class: "rel-glyph" },
            svgEl("circle", { cy: -3.5, r: 3 }),
            svgEl("path", { d: "M -6 6 C -6 2 6 2 6 6" }),
          );
    const group = svgEl(
      "g",
      {
        class: `rel-node rel-node--${node.kind}`,
        transform: `translate(${p.x.toFixed(1)}, ${p.y.toFixed(1)})`,
        "data-node": node.id,
        "data-kind": node.kind,
        tabindex: 0,
        role: "button",
        "aria-label": tip,
      },
      svgEl("title", {}, tip),
      shape,
      glyph,
      svgEl("text", { y: personR + 13, "text-anchor": "middle", class: "rel-node-label" }, trimLabel(node.name, 14)),
    );
    group.addEventListener("click", (event) => {
      event.stopPropagation();
      setFocus(node.id);
    });
    group.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        setFocus(node.id);
      }
    });
    nodesLayer.append(group);
    nodeEls.push({ el: group, id: node.id });
  }

  const svg = svgEl(
    "svg",
    { class: "rel-graph", viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": title },
    defs,
    edgesLayer,
    nodesLayer,
  );
  svg.addEventListener("click", () => setFocus(undefined));

  return el("section", { className: "card rel-graph-card" }, svg);
}
