import { useDeferredValue, useId, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { cn } from "@/lib/utils";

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

const ATTITUDES: readonly RelationEdge["attitude"][] = ["ally", "friendly", "neutral", "tense", "hostile"];
const ATTITUDE_STROKE: Record<RelationEdge["attitude"], string> = {
  ally: "var(--good)",
  friendly: "var(--accent-2)",
  neutral: "var(--muted)",
  tense: "var(--warn)",
  hostile: "var(--danger)",
};
const ATTITUDE_BADGE: Record<RelationEdge["attitude"], "success" | "secondary" | "outline" | "warning" | "destructive"> = {
  ally: "success",
  friendly: "secondary",
  neutral: "outline",
  tense: "warning",
  hostile: "destructive",
};
const W = 360;
const H = 224;

function trimLabel(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}\u2026`;
}

function layout(nodes: readonly RelationNode[]): Map<string, { x: number; y: number }> {
  const pos = new Map<string, { x: number; y: number }>();
  const n = nodes.length;
  if (n === 1) return pos.set(nodes[0]!.id, { x: W / 2, y: H / 2 - 6 });
  if (n === 2) return pos.set(nodes[0]!.id, { x: 92, y: H / 2 - 6 }).set(nodes[1]!.id, { x: W - 92, y: H / 2 - 6 });
  const rx = 122;
  const ry = n > 8 ? 78 : 72;
  const cy = 102;
  for (let i = 0; i < n; i++) {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / n;
    pos.set(nodes[i]!.id, { x: W / 2 + rx * Math.cos(angle), y: cy + ry * Math.sin(angle) });
  }
  return pos;
}

/**
 * Accessible, interactive SVG network of people and factions.
 * Uses `role="region"` + `role="group"` (never `role="img"` wrapping interactive buttons) and pairs
 * the interactive SVG with a keyboard/screen-reader accessible connection list.
 */
export function RelationsGraph({ data, title }: { data: RelationsGraphData; title: string }) {
  const uid = useId().replace(/:/g, "");
  const [focused, setFocused] = useState<string | undefined>(undefined);
  const deferredData = useDeferredValue(data);

  const pos = useMemo(() => layout(deferredData.nodes), [deferredData.nodes]);
  const byId = useMemo(() => new Map(deferredData.nodes.map((node) => [node.id, node])), [deferredData.nodes]);
  const personR = deferredData.nodes.length > 8 ? 13 : 16;

  const connected = useMemo(() => {
    if (!focused) return new Set<string>();
    const set = new Set<string>([focused]);
    for (const edge of deferredData.edges) {
      if (edge.from === focused || edge.to === focused) {
        set.add(edge.from);
        set.add(edge.to);
      }
    }
    return set;
  }, [focused, deferredData.edges]);

  const toggleFocus = (id: string) => setFocused((prev) => (prev === id ? undefined : id));

  const visibleEdges = useMemo(
    () => (focused ? deferredData.edges.filter((e) => e.from === focused || e.to === focused) : deferredData.edges),
    [focused, deferredData.edges],
  );

  return (
    <section
      role="region"
      aria-label={title}
      data-plugin="official.relations"
      className="card rel-graph-card space-y-2.5 rounded-md border border-border bg-card p-3 shadow-[var(--shadow-sm)]"
    >
      <svg
        role="group"
        aria-label={title}
        className="rel-graph block h-auto w-full select-none overflow-visible"
        viewBox={`0 0 ${W} ${H}`}
        onClick={() => setFocused(undefined)}
      >
        <defs>
          {ATTITUDES.map((attitude) => (
            <marker
              key={attitude}
              id={`rel-arrow-${attitude}-${uid}`}
              viewBox="0 0 8 8"
              refX={7}
              refY={4}
              markerWidth={6}
              markerHeight={6}
              orient="auto"
            >
              <path d="M 0 1 L 7 4 L 0 7 z" fill={ATTITUDE_STROKE[attitude]} className={`rel-arrow rel-arrow--${attitude}`} />
            </marker>
          ))}
        </defs>

        <g className="rel-edges">
          {deferredData.edges.map((edge, idx) => {
            const a = pos.get(edge.from);
            const b = pos.get(edge.to);
            const fromNode = byId.get(edge.from);
            const toNode = byId.get(edge.to);
            if (!a || !b || !fromNode || !toNode) return null;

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
            const sx = a.x + ux * rawStart * scale;
            const sy = a.y + uy * rawStart * scale;
            const ex = b.x - ux * rawEnd * scale;
            const ey = b.y - uy * rawEnd * scale;
            const bend = !edge.mutual && deferredData.edges.some((o) => !o.mutual && o.from === edge.to && o.to === edge.from) ? 24 : 0;
            const cx = (sx + ex) / 2 - uy * bend;
            const cy = (sy + ey) / 2 + ux * bend;
            const mx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
            const my = 0.25 * sy + 0.5 * cy + 0.25 * ey;
            const d = bend
              ? `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`
              : `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}`;
            const shortLabel = trimLabel(edge.label, 12);
            const labelW = Array.from(shortLabel).reduce((n, ch) => n + (ch.charCodeAt(0) > 255 ? 9.5 : 5.6), 0);
            const pillW = Math.min(96, Math.max(30, labelW + 12));
            const tip = `${fromNode.name} ${edge.mutual ? "\u2194" : "\u2192"} ${toNode.name}: ${edge.label}${edge.note ? ` \u2014 ${edge.note}` : ""}`;
            const hit = focused !== undefined && (edge.from === focused || edge.to === focused);
            const dim = focused !== undefined && !hit;

            return (
              <g
                key={`${edge.from}-${edge.to}-${idx}`}
                data-from={edge.from}
                data-to={edge.to}
                data-attitude={edge.attitude}
                className={cn(
                  "rel-edge transition-opacity duration-[var(--dur-fast)]",
                  hit && "is-focus",
                  dim && "is-dim opacity-25",
                )}
              >
                <title>{tip}</title>
                <path
                  d={d}
                  fill="none"
                  stroke={ATTITUDE_STROKE[edge.attitude]}
                  strokeWidth={hit ? 2.2 : 1.5}
                  markerEnd={edge.mutual ? undefined : `url(#rel-arrow-${edge.attitude}-${uid})`}
                  className={`rel-edge-line rel-edge--${edge.attitude}`}
                />
                <rect
                  x={Number((mx - pillW / 2).toFixed(1))}
                  y={Number((my - 8).toFixed(1))}
                  width={Number(pillW.toFixed(1))}
                  height={16}
                  rx={4}
                  fill="var(--dialog-bg)"
                  stroke={ATTITUDE_STROKE[edge.attitude]}
                  strokeOpacity={0.55}
                  strokeWidth={0.9}
                  className="rel-edge-pill"
                />
                <text
                  x={Number(mx.toFixed(1))}
                  y={Number((my + 3).toFixed(1))}
                  textAnchor="middle"
                  fill="var(--text)"
                  fontSize={9.5}
                  className="rel-edge-label"
                >
                  {shortLabel}
                </text>
              </g>
            );
          })}
        </g>

        <g className="rel-nodes">
          {deferredData.nodes.map((node) => {
            const p = pos.get(node.id);
            if (!p) return null;
            const tip = node.about ? `${node.name} \u2014 ${node.about}` : node.name;
            const isFocused = focused === node.id;
            const isConnected = focused !== undefined && connected.has(node.id);
            const dim = focused !== undefined && !isConnected;

            return (
              <g
                key={node.id}
                transform={`translate(${p.x.toFixed(1)}, ${p.y.toFixed(1)})`}
                data-node={node.id}
                data-kind={node.kind}
                tabIndex={0}
                role="button"
                aria-pressed={isFocused}
                aria-label={tip}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleFocus(node.id);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggleFocus(node.id);
                  }
                }}
                className={cn(
                  `rel-node rel-node--${node.kind} cursor-pointer outline-none transition-opacity duration-[var(--dur-fast)]`,
                  isFocused && "is-focus",
                  dim && "is-dim opacity-30",
                )}
              >
                <title>{tip}</title>
                {node.kind === "faction" ? (
                  <rect
                    x={-18}
                    y={-13}
                    width={36}
                    height={26}
                    rx={6}
                    fill="var(--raised)"
                    stroke={isFocused ? "var(--accent)" : "var(--line-strong)"}
                    strokeWidth={isFocused ? 2 : 1.3}
                    className="rel-shape rel-shape--faction"
                  />
                ) : (
                  <circle
                    r={personR}
                    fill="var(--raised)"
                    stroke={isFocused ? "var(--accent)" : "var(--line-strong)"}
                    strokeWidth={isFocused ? 2 : 1.3}
                    className="rel-shape rel-shape--person"
                  />
                )}
                {node.kind === "faction" ? (
                  <path
                    d="M -5 -5 H 5 V 0 C 5 3.5 0 6 0 6 C 0 6 -5 3.5 -5 0 Z"
                    fill="none"
                    stroke="var(--text)"
                    strokeWidth={1.3}
                    className="rel-glyph"
                  />
                ) : (
                  <g fill="none" stroke="var(--text)" strokeWidth={1.3} className="rel-glyph">
                    <circle cy={-3.5} r={3} />
                    <path d="M -6 6 C -6 2 6 2 6 6" />
                  </g>
                )}
                <text
                  y={personR + 13}
                  textAnchor="middle"
                  fill="var(--text)"
                  fontSize={10.5}
                  fontWeight={isFocused ? 600 : 500}
                  className="rel-node-label"
                >
                  {trimLabel(node.name, 14)}
                </text>
              </g>
            );
          })}
        </g>
      </svg>

      {visibleEdges.length > 0 ? (
        <ul className="space-y-1.5 border-t border-border pt-2.5 text-xs">
          {visibleEdges.map((edge, idx) => {
            const fromNode = byId.get(edge.from);
            const toNode = byId.get(edge.to);
            if (!fromNode || !toNode) return null;
            return (
              <li key={`${edge.from}-${edge.to}-${idx}`} className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="min-w-0 text-foreground">
                  <button
                    type="button"
                    onClick={() => toggleFocus(edge.from)}
                    className="cursor-pointer font-medium hover:text-primary"
                  >
                    {fromNode.name}
                  </button>
                  <span className="mx-1 text-muted-foreground" aria-hidden="true">
                    {edge.mutual ? "\u2194" : "\u2192"}
                  </span>
                  <button
                    type="button"
                    onClick={() => toggleFocus(edge.to)}
                    className="cursor-pointer font-medium hover:text-primary"
                  >
                    {toNode.name}
                  </button>
                </span>
                <Badge variant={ATTITUDE_BADGE[edge.attitude]}>{edge.label}</Badge>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
