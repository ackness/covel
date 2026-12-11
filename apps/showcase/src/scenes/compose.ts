import { caption } from "../components";
import { el, pose } from "../dom";
import { ease, lerp, rng, tw } from "../timeline";
import type { SceneFactory } from "../types";

const TILES: [string, string][] = [
  ["narrator", "agent"],
  ["action-check", "function"],
  ["quests", "agent"],
  ["bag", "function"],
  ["affinity", "agent"],
  ["scene-stage", "function"],
  ["world-time", "mixed"],
  ["npc-graph", "mixed"],
  ["world-ir", "agent"],
  ["memory", "ui · data"],
];
const CX = 960,
  CY = 652,
  RX = 640,
  RY = 292;
const SVGNS = "http://www.w3.org/2000/svg";

export const compose: SceneFactory = (ctx) => {
  const root = el("div", "scene bg-base");
  const floorWrap = el("div", "floor-wrap", root);
  const floor = el("div", "floor", floorWrap);

  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", "wires");
  svg.setAttribute("viewBox", "0 0 1920 1080");
  root.appendChild(svg);

  const core = el("div", "core", root);
  const coreRing = el("i", "core-ring", core);
  el(
    "div",
    "core-label",
    core,
    `${ctx.copy.compose.kernel}<span>${ctx.copy.compose.kernelNote}</span>`,
  );

  const R = rng(11);
  const slot = (i: number) => {
    const a = -Math.PI / 2 + (i / TILES.length) * Math.PI * 2;
    return { x: CX + RX * Math.cos(a), y: CY + RY * Math.sin(a), a };
  };
  const mk = (name: string, kind: string, extra = "") => {
    const tile = el(
      "div",
      `tile ${extra}`,
      root,
      `<i class="k-${kind.split(" ")[0]}"></i><b>${name}</b><span>${kind}</span>`,
    );
    return tile;
  };
  const tiles = TILES.map(([name, kind], i) => {
    const s = slot(i);
    const line = document.createElementNS(SVGNS, "line");
    line.setAttribute("pathLength", "1");
    line.setAttribute("stroke-dasharray", "1 1");
    const r0 = 128;
    line.setAttribute("x1", String(CX + Math.cos(s.a) * r0 * 1.15));
    line.setAttribute("y1", String(CY + Math.sin(s.a) * r0 * 0.9));
    line.setAttribute("x2", String(s.x));
    line.setAttribute("y2", String(s.y));
    svg.appendChild(line);
    const dot = document.createElementNS(SVGNS, "circle");
    dot.setAttribute("r", "4");
    dot.setAttribute("class", "flow");
    svg.appendChild(dot);
    return {
      tile: mk(name, kind),
      line,
      dot,
      from: { x: R() * 1920, y: 1180 + R() * 300, r: (R() - 0.5) * 70 },
      land: 0.3 + i * 0.07,
      s,
    };
  });
  const swapIn = mk("noir-narrator", "agent", "tile-community");
  el("em", "tile-badge", swapIn, ctx.copy.compose.community);
  const swapNote = el("div", "swap-note", root, ctx.copy.compose.swapNote);

  const cap = caption(
    root,
    ctx.copy.compose.kicker,
    ctx.copy.compose.title,
    ctx.copy.sep,
  );

  const place = (
    e: HTMLElement,
    x: number,
    y: number,
    extra: Parameters<typeof pose>[1] = {},
  ) => pose(e, { x: x - 115, y: y - 34, ...extra });

  return {
    id: "compose",
    dur: 5.8,
    root,
    brand: true,
    update(t) {
      floor.style.backgroundPosition = `0 ${t * 46 * ctx.ambient}px`;
      const pc = tw(t, 0.1, 0.9, ease.spring);
      pose(core, {
        x: CX - 130,
        y: CY - 130,
        s: 0.5 + 0.5 * pc,
        o: tw(t, 0.1, 0.5),
      });
      pose(coreRing, { r: t * 38 });

      tiles.forEach((d, i) => {
        const p = tw(t, d.land, d.land + 1.0, ease.spring);
        const x = lerp(d.from.x, d.s.x, p),
          y = lerp(d.from.y, d.s.y, p);
        const out = i === 0 ? tw(t, 3.2, 3.65, ease.inCubic) : 0;
        place(d.tile, x, y - out * 70, {
          r: d.from.r * (1 - Math.min(1, p)),
          s: 0.92 + 0.08 * Math.min(1, p) - 0.2 * out,
          o: Math.min(1, p * 2) * (1 - out),
        });
        const lp = tw(t, d.land + 0.55, d.land + 1.05, ease.inOutCubic);
        const relight = i === 0 ? tw(t, 4.05, 4.5, ease.inOutCubic) : 1;
        const visible = i === 0 && t > 3.2 ? relight : lp;
        d.line.style.strokeDashoffset = String(1 - visible);
        d.line.classList.toggle("hot", i === 0 && t > 4.05);
        // data pulses travel from plugin to kernel
        const ph = ((((t - 1.9) * 0.75 + i * 0.137) % 1) + 1) % 1;
        const on = t > 1.9 && !(i === 0 && t > 3.1 && t < 4.5);
        const x1 = +d.line.getAttribute("x1")!,
          y1 = +d.line.getAttribute("y1")!;
        d.dot.setAttribute("cx", String(lerp(d.s.x, x1, ph)));
        d.dot.setAttribute("cy", String(lerp(d.s.y, y1, ph)));
        d.dot.style.opacity = on
          ? String(Math.sin(Math.PI * ph) * tw(t, 1.9, 2.3))
          : "0";
      });
      const s0 = tiles[0]!.s;
      const pi = tw(t, 3.55, 4.4, ease.spring);
      place(swapIn, s0.x, lerp(s0.y - 150, s0.y, pi), {
        o: Math.min(1, tw(t, 3.55, 3.8)),
        s: 0.9 + 0.1 * Math.min(1, pi),
      });
      const pn = tw(t, 4.3, 4.7, ease.outQuint);
      pose(swapNote, { x: s0.x + 140, y: s0.y - 14 + (1 - pn) * 10, o: pn });
      cap(t, 0.2);
    },
  };
};
