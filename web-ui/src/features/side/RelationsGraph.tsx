import { Maximize, Maximize2, X, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { IconButton } from "@/components/ui/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";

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

function trimLabel(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}\u2026`;
}

function approxTextWidth(text: string, fontSize: number): number {
  let w = 0;
  for (const ch of text) w += ch.charCodeAt(0) > 255 ? fontSize * 0.96 : fontSize * 0.58;
  return w;
}

type NodePlacement = { x: number; y: number; ux: number; uy: number };

function computeLayout(
  nodes: readonly RelationNode[],
  expanded: boolean,
): { w: number; h: number; personR: number; pos: Map<string, NodePlacement> } {
  const n = nodes.length;
  const dense = !expanded && n > 6;
  const w = expanded ? 760 : dense ? 480 : 380;
  const h = expanded ? 520 : dense ? 330 : 250;
  const personR = expanded ? 18 : dense ? 12 : 15;
  const pos = new Map<string, NodePlacement>();
  if (n === 1) {
    pos.set(nodes[0]!.id, { x: w / 2, y: h / 2, ux: 0, uy: 1 });
    return { w, h, personR, pos };
  }
  if (n === 2) {
    pos.set(nodes[0]!.id, { x: w * 0.28, y: h / 2, ux: -1, uy: 0 });
    pos.set(nodes[1]!.id, { x: w * 0.72, y: h / 2, ux: 1, uy: 0 });
    return { w, h, personR, pos };
  }
  const rx = expanded ? 250 : dense ? 148 : 114;
  const ry = expanded ? 176 : dense ? 104 : 76;
  const cx = w / 2;
  const cy = h / 2;
  for (let i = 0; i < n; i++) {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / n;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    pos.set(nodes[i]!.id, { x: cx + rx * ux, y: cy + ry * uy, ux, uy });
  }
  return { w, h, personR, pos };
}

type GraphViewport = { zoom: number; tx: number; ty: number };
const DEFAULT_VIEWPORT: GraphViewport = { zoom: 1, tx: 0, ty: 0 };
const clampZoom = (z: number) => Math.round(Math.min(3, Math.max(0.5, z)) * 100) / 100;

function GraphSvg({
  data,
  title,
  expanded,
  viewport,
  onPan,
  onWheelZoom,
  focused,
  connected,
  byId,
  onToggleFocus,
  onClearFocus,
}: {
  data: RelationsGraphData;
  title: string;
  expanded: boolean;
  viewport?: GraphViewport;
  onPan?: (dx: number, dy: number) => void;
  onWheelZoom?: (delta: number) => void;
  focused: string | undefined;
  connected: ReadonlySet<string>;
  byId: ReadonlyMap<string, RelationNode>;
  onToggleFocus: (id: string) => void;
  onClearFocus: () => void;
}) {
  const uid = useId().replace(/:/g, "");
  const { w, h, personR, pos } = useMemo(() => computeLayout(data.nodes, expanded), [data.nodes, expanded]);
  const showAllEdgePills = expanded || focused !== undefined || data.nodes.length <= 7;
  const labelFontSize = expanded ? 12 : data.nodes.length > 8 ? 10 : 10.5;
  const maxNodeChars = expanded ? 18 : data.nodes.length > 8 ? 8 : 12;
  const dragRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [panning, setPanning] = useState(false);

  useEffect(() => {
    const el = svgRef.current;
    if (!el || !expanded || !onWheelZoom) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      onWheelZoom(e.deltaY < 0 ? 0.25 : -0.25);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [expanded, onWheelZoom]);

  const zoom = expanded && viewport ? viewport.zoom : 1;
  const vw = w / zoom;
  const vh = h / zoom;
  const vx = (w - vw) / 2 - (expanded && viewport ? viewport.tx : 0);
  const vy = (h - vh) / 2 - (expanded && viewport ? viewport.ty : 0);

  return (
    <svg
      ref={svgRef}
      role="group"
      aria-label={title}
      className={cn("rel-graph block h-auto w-full select-none overflow-visible", expanded && "touch-none", expanded && (panning ? "cursor-grabbing" : "cursor-grab"))}
      viewBox={`${vx.toFixed(1)} ${vy.toFixed(1)} ${vw.toFixed(1)} ${vh.toFixed(1)}`}
      onPointerDown={expanded && onPan ? (e) => {
        if (e.button !== 0 || (e.target as Element | null)?.closest(".rel-node")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = { x: e.clientX, y: e.clientY, moved: false };
        setPanning(true);
      } : undefined}
      onPointerMove={expanded && onPan ? (e) => {
        const drag = dragRef.current;
        if (!drag) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const dx = e.clientX - drag.x;
        const dy = e.clientY - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
        drag.x = e.clientX;
        drag.y = e.clientY;
        if (rect.width > 0 && rect.height > 0) onPan((dx * vw) / rect.width, (dy * vh) / rect.height);
      } : undefined}
      onPointerUp={expanded && onPan ? (e) => {
        const moved = dragRef.current?.moved;
        if (!dragRef.current) return;
        dragRef.current = null;
        setPanning(false);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
        if (!moved) onClearFocus();
      } : undefined}
      onPointerCancel={() => (dragRef.current = null, setPanning(false))}
      onClick={!expanded ? onClearFocus : undefined}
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
        {data.edges.map((edge, idx) => {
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
          const rawStart = fromNode.kind === "faction" ? personR + 6 : personR + 3;
          const rawEnd = (toNode.kind === "faction" ? personR + 6 : personR + 3) + (edge.mutual ? 0 : 3);
          const maxPad = Math.max(0, dist - 6);
          const padSum = rawStart + rawEnd;
          const scale = padSum > maxPad && padSum > 0 ? maxPad / padSum : 1;
          const sx = a.x + ux * rawStart * scale;
          const sy = a.y + uy * rawStart * scale;
          const ex = b.x - ux * rawEnd * scale;
          const ey = b.y - uy * rawEnd * scale;
          const bend = !edge.mutual && data.edges.some((o) => !o.mutual && o.from === edge.to && o.to === edge.from) ? 24 : 0;
          const cx = (sx + ex) / 2 - uy * bend;
          const cy = (sy + ey) / 2 + ux * bend;
          const t = bend ? 0.5 : idx % 2 === 0 ? 0.44 : 0.56;
          const mt = 1 - t;
          const mx = mt * mt * sx + 2 * mt * t * cx + t * t * ex;
          const my = mt * mt * sy + 2 * mt * t * cy + t * t * ey;
          const d = bend
            ? `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`
            : `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${ex.toFixed(1)} ${ey.toFixed(1)}`;
          const shortLabel = trimLabel(edge.label, expanded ? 16 : 10);
          const edgeFontSize = expanded ? 10.5 : 9;
          const pillW = Math.min(expanded ? 128 : 88, Math.max(28, approxTextWidth(shortLabel, edgeFontSize) + 12));
          const tip = `${fromNode.name} ${edge.mutual ? "\u2194" : "\u2192"} ${toNode.name}: ${edge.label}${edge.note ? ` \u2014 ${edge.note}` : ""}`;
          const hit = focused !== undefined && (edge.from === focused || edge.to === focused);
          const dim = focused !== undefined && !hit;
          const showPill = showAllEdgePills && (!dim || expanded);

          return (
            <g
              key={`${edge.from}-${edge.to}-${idx}`}
              data-from={edge.from}
              data-to={edge.to}
              data-attitude={edge.attitude}
              className={cn(
                "rel-edge transition-opacity duration-[var(--dur-fast)]",
                hit && "is-focus",
                dim && "is-dim opacity-20",
              )}
            >
              <title>{tip}</title>
              <path
                d={d} fill="none" stroke={ATTITUDE_STROKE[edge.attitude]}
                strokeWidth={hit ? 2.2 : 1.4} strokeOpacity={hit ? 1 : 0.78}
                markerEnd={edge.mutual ? undefined : `url(#rel-arrow-${edge.attitude}-${uid})`}
                className={`rel-edge-line rel-edge--${edge.attitude}`}
              />
              {showPill ? (
                <>
                  <rect
                    x={Number((mx - pillW / 2).toFixed(1))} y={Number((my - 8).toFixed(1))}
                    width={Number(pillW.toFixed(1))} height={16} rx={4}
                    fill="var(--dialog-bg)" fillOpacity={0.92}
                    stroke={ATTITUDE_STROKE[edge.attitude]} strokeOpacity={0.55} strokeWidth={0.9}
                    className="rel-edge-pill"
                  />
                  <text
                    x={Number(mx.toFixed(1))} y={Number((my + 3).toFixed(1))}
                    textAnchor="middle" fill="var(--text)" fontSize={edgeFontSize} className="rel-edge-label"
                  >
                    {shortLabel}
                  </text>
                </>
              ) : null}
            </g>
          );
        })}
      </g>

      <g className="rel-nodes">
        {data.nodes.map((node) => {
          const p = pos.get(node.id);
          if (!p) return null;
          const tip = node.about ? `${node.name} \u2014 ${node.about}` : node.name;
          const isFocused = focused === node.id;
          const isConnected = focused !== undefined && connected.has(node.id);
          const dim = focused !== undefined && !isConnected;
          const shortName = trimLabel(node.name, maxNodeChars);
          const pillW = Math.max(32, approxTextWidth(shortName, labelFontSize) + 10);
          const pillH = labelFontSize + 6;
          // Push labels radially outward along the perimeter so neighboring nodes & inner edges stay clear.
          const labelAnchor: "start" | "middle" | "end" =
            Math.abs(p.ux) < 0.35 ? "middle" : p.ux > 0 ? "start" : "end";
          const pad = (node.kind === "faction" ? personR + 7 : personR + 5);
          const lx = Math.abs(p.ux) < 0.35 ? 0 : p.ux > 0 ? pad : -pad;
          const ly = Math.abs(p.ux) < 0.35 ? (p.uy < 0 ? -(pad + 5) : pad + pillH - 4) : p.uy * 6 + 3.5;
          const rectX = labelAnchor === "middle" ? -pillW / 2 : labelAnchor === "start" ? lx - 5 : lx - pillW + 5;
          const rectY = ly - labelFontSize * 0.84 - 2;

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
                onToggleFocus(node.id);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onToggleFocus(node.id);
                } else if (e.key === "Escape" && focused !== undefined) {
                  e.preventDefault();
                  e.stopPropagation();
                  onClearFocus();
                }
              }}
              className={cn(
                `rel-node rel-node--${node.kind} cursor-pointer transition-opacity duration-[var(--dur-fast)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary [&:focus-visible_.rel-shape]:stroke-[var(--accent)] [&:focus-visible_.rel-shape]:stroke-[2.6]`,
                isFocused && "is-focus",
                dim && "is-dim opacity-30",
              )}
            >
              <title>{tip}</title>
              {node.kind === "faction" ? (
                <rect
                  x={-(personR + 4)} y={-(personR - 1)} width={(personR + 4) * 2} height={(personR - 1) * 2} rx={6}
                  fill="var(--raised)" stroke={isFocused ? "var(--accent)" : "var(--line-strong)"}
                  strokeWidth={isFocused ? 2.2 : 1.3} className="rel-shape rel-shape--faction"
                />
              ) : (
                <circle
                  r={personR} fill="var(--raised)" stroke={isFocused ? "var(--accent)" : "var(--line-strong)"}
                  strokeWidth={isFocused ? 2.2 : 1.3} className="rel-shape rel-shape--person"
                />
              )}
              {node.kind === "faction" ? (
                <path d="M -5 -5 H 5 V 0 C 5 3.5 0 6 0 6 C 0 6 -5 3.5 -5 0 Z" fill="none" stroke="var(--text)" strokeWidth={1.3} className="rel-glyph" />
              ) : (
                <g fill="none" stroke="var(--text)" strokeWidth={1.3} className="rel-glyph"><circle cy={-3.5} r={3} /><path d="M -6 6 C -6 2 6 2 6 6" /></g>
              )}
              <rect
                x={Number(rectX.toFixed(1))} y={Number(rectY.toFixed(1))}
                width={Number(pillW.toFixed(1))} height={Number(pillH.toFixed(1))} rx={4}
                fill="var(--dialog-bg)" fillOpacity={0.88}
                stroke={isFocused ? "var(--accent)" : "var(--line)"} strokeWidth={isFocused ? 1.1 : 0.7}
              />
              <text
                x={Number(lx.toFixed(1))} y={Number(ly.toFixed(1))}
                textAnchor={labelAnchor} fill="var(--text)" fontSize={labelFontSize}
                fontWeight={isFocused ? 600 : 500} className="rel-node-label"
              >
                {shortName}
              </text>
            </g>
          );
        })}
      </g>
    </svg>
  );
}

/**
 * Accessible, interactive SVG network of people and factions with radial label spacing and an expandable full-view Dialog.
 * Uses `role="region"` + `role="group"` (never `role="img"` wrapping interactive buttons) and pairs
 * the interactive SVG with a keyboard/screen-reader accessible connection list.
 */
export function RelationsGraph({ data, title }: { data: RelationsGraphData; title: string }) {
  const { t } = useApp();
  const [focused, setFocused] = useState<string | undefined>(undefined);
  const [expanded, setExpanded] = useState(false);
  const [viewport, setViewport] = useState<GraphViewport>(DEFAULT_VIEWPORT);
  const deferredData = useDeferredValue(data);

  const zoomBy = useCallback((d: number) => setViewport((p) => ({ ...p, zoom: clampZoom(p.zoom + d) })), []);
  const panBy = useCallback((dx: number, dy: number) => {
    setViewport((p) => ({ ...p, tx: Math.max(-420, Math.min(420, p.tx + dx)), ty: Math.max(-320, Math.min(320, p.ty + dy)) }));
  }, []);
  const fitGraph = useCallback(() => setViewport(DEFAULT_VIEWPORT), []);

  useEffect(() => {
    if (!expanded) return setViewport(DEFAULT_VIEWPORT);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || document.activeElement?.matches("input, textarea, select, [contenteditable]")) return;
      if (e.key === "+" || e.key === "=") (e.preventDefault(), zoomBy(0.25));
      else if (e.key === "-" || e.key === "_") (e.preventDefault(), zoomBy(-0.25));
      else if (e.key === "0") (e.preventDefault(), fitGraph());
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded, fitGraph, zoomBy]);

  const byId = useMemo(() => new Map(deferredData.nodes.map((node) => [node.id, node])), [deferredData.nodes]);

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

  const focusedNode = focused ? byId.get(focused) : undefined;
  const edgeList = focusedNode || visibleEdges.length > 0 ? (
    <div className="min-w-0 space-y-2 border-t border-border pt-2.5 text-xs">
      {focusedNode ? (
        <div className="flex items-start justify-between gap-2 rounded-sm bg-secondary/45 px-2.5 py-1.5">
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold text-foreground">{focusedNode.name}</div>
            {focusedNode.about ? <p className="leading-relaxed text-muted-foreground">{focusedNode.about}</p> : null}
          </div>
          <button type="button" onClick={() => setFocused(undefined)} aria-label={t("clear")} className="shrink-0 cursor-pointer text-muted-foreground hover:text-foreground">
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {visibleEdges.length > 0 ? (
        <ul className="min-w-0 space-y-2">
          {visibleEdges.map((edge, idx) => {
            const fromNode = byId.get(edge.from);
            const toNode = byId.get(edge.to);
            if (!fromNode || !toNode) return null;
            return (
              <li key={`${edge.from}-${edge.to}-${idx}`} className="min-w-0 space-y-0.5">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
                  <span className="min-w-0 break-words text-foreground">
                    <button type="button" onClick={() => toggleFocus(edge.from)} className="cursor-pointer font-medium hover:text-primary">{fromNode.name}</button>
                    <span className="mx-1 text-muted-foreground" aria-hidden="true">{edge.mutual ? "\u2194" : "\u2192"}</span>
                    <button type="button" onClick={() => toggleFocus(edge.to)} className="cursor-pointer font-medium hover:text-primary">{toNode.name}</button>
                  </span>
                  <Badge variant={ATTITUDE_BADGE[edge.attitude]} className="max-w-full truncate">{edge.label}</Badge>
                </div>
                {edge.note ? <p className="break-words text-[11px] leading-relaxed text-muted-foreground">{edge.note}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  ) : null;

  return (
    <>
      <section
        role="region"
        aria-label={title}
        data-slot="relations-graph"
        data-plugin="official.relations"
        className="card rel-graph-card min-w-0 space-y-2.5 overflow-hidden rounded-md border border-border bg-card p-3 shadow-[var(--card-shadow)]"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">{title}</h2>
          <IconButton
            variant="ghost"
            size="icon-sm"
            aria-label={`${title}: ${t("expand")}`}
            data-slot="relations-expand"
            onClick={() => setExpanded(true)}
          >
            <Maximize2 aria-hidden="true" />
          </IconButton>
        </div>

        <GraphSvg
          data={deferredData}
          title={title}
          expanded={false}
          focused={focused}
          connected={connected}
          byId={byId}
          onToggleFocus={toggleFocus}
          onClearFocus={() => setFocused(undefined)}
        />

        {edgeList}
      </section>

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          closeLabel={t("close")}
          data-slot="relations-dialog"
          className="h-[min(86dvh,46rem)] w-[min(95vw,56rem)]"
        >
          <DialogHeader className="flex-row items-center justify-between gap-2 pe-10">
            <DialogTitle>{title}</DialogTitle>
            <div data-slot="relations-zoom-controls" className="flex shrink-0 items-center gap-1">
              <IconButton variant="ghost" size="icon-sm" data-slot="graph-zoom-out" aria-label={t("graph_zoom_out")} disabled={viewport.zoom <= 0.5} onClick={() => zoomBy(-0.25)}>
                <ZoomOut aria-hidden="true" />
              </IconButton>
              <span data-slot="graph-zoom-level" className="covel-tabular min-w-11 text-center text-xs text-muted-foreground">{Math.round(viewport.zoom * 100)}%</span>
              <IconButton variant="ghost" size="icon-sm" data-slot="graph-zoom-in" aria-label={t("graph_zoom_in")} disabled={viewport.zoom >= 3} onClick={() => zoomBy(0.25)}>
                <ZoomIn aria-hidden="true" />
              </IconButton>
              <IconButton variant="ghost" size="icon-sm" data-slot="graph-fit" aria-label={t("graph_fit")} disabled={viewport.zoom === 1 && viewport.tx === 0 && viewport.ty === 0} onClick={fitGraph}>
                <Maximize aria-hidden="true" />
              </IconButton>
            </div>
          </DialogHeader>
          <ScrollArea className="flex-1 px-5 py-4">
            <div className="space-y-4">
              <div className="overflow-hidden rounded-md border border-border/60 bg-background/40 p-2">
                <GraphSvg
                  data={deferredData}
                  title={title}
                  expanded
                  viewport={viewport}
                  onPan={panBy}
                  onWheelZoom={zoomBy}
                  focused={focused}
                  connected={connected}
                  byId={byId}
                  onToggleFocus={toggleFocus}
                  onClearFocus={() => setFocused(undefined)}
                />
              </div>
              {edgeList}
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </>
  );
}
