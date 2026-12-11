import { caption } from "../components";
import { el, img, pose } from "../dom";
import { ease, lerp, prog, tw } from "../timeline";
import type { SceneFactory } from "../types";

const ART = [
  "lantern-barrow-hero.webp",
  "world-haruka-academy.webp",
  "world-mistport.webp",
  "world-last-train.webp",
];
const W = 360,
  H = 470,
  GAP = 44,
  TOP = 338;
const X0 = (1920 - (W * 4 + GAP * 3)) / 2;

export const worlds: SceneFactory = (ctx) => {
  const c = ctx.copy.worlds;
  const CARDS = c.cards.map((card, i) => ({ ...card, src: ART[i]! }));
  const root = el("div", "scene bg-base");
  const persp = el("div", "persp", root);
  const cards = CARDS.map((c, i) => {
    const card = el("div", "card", persp);
    card.style.left = `${X0 + i * (W + GAP)}px`;
    card.style.top = `${TOP}px`;
    img(ctx.asset(c.src), "cover", card);
    el("div", "card-shade", card);
    const meta = el("div", "card-meta", card);
    el("div", "card-name", meta, c.name);
    el("div", "card-sub", meta, c.sub);
    el(
      "div",
      "card-tags",
      meta,
      c.tags.map((x) => `<span>${x}</span>`).join(""),
    );
    const ring = el("div", "card-ring", card);
    return { card, ring, meta };
  });

  // Shared-element expansion: one box morphs from the card rect to full-bleed.
  const hero = el("div", "hero", root);
  img(ctx.asset("lantern-barrow-hero.webp"), "cover", hero);
  const heroCardShade = el("div", "card-shade", hero);
  const heroRing = el("div", "card-ring", hero);
  const heroShade = el("div", "hero-shade", hero);
  const heroText = el("div", "hero-text", root);
  const heroTitle = el("div", "hero-title", heroText, c.heroTitle);
  const heroSub = el("div", "hero-sub", heroText, c.heroSub);
  const chipRow = el("div", "hero-chips", heroText);
  const chips = c.pack.map((p) => el("span", "chip", chipRow, p));

  const cursor = el(
    "div",
    "cursor",
    root,
    `<svg viewBox="0 0 24 24" width="44" height="44"><path d="M4 2l15 11.2-6.6.9 3.9 7.4-2.9 1.5-3.9-7.5L4 20z" fill="#fff" stroke="#14112c" stroke-width="1.4" stroke-linejoin="round"/></svg>`,
  );
  const ripple = el("div", "ripple", root);

  const cap = caption(root, c.kicker, c.title, ctx.copy.sep);

  const cx = X0 + W / 2,
    cy = TOP + H / 2;
  return {
    id: "worlds",
    dur: 5.2,
    root,
    brand: true,
    update(t) {
      const sel = tw(t, 1.7, 2.2, ease.inOutCubic); // hover / select
      const exp = tw(t, 2.35, 3.25, ease.inOutQuint); // expand
      cards.forEach(({ card, ring, meta }, i) => {
        const p = tw(t, 0.25 + i * 0.1, 1.35 + i * 0.1, ease.outQuint);
        const off = i - 1.5;
        const chosen = i === 0;
        const flat = chosen ? sel : 0;
        const drop = chosen ? 0 : tw(t, 2.2, 2.8, ease.inCubic);
        const bob = Math.sin(t * 1.4 + i * 1.3) * 6 * ctx.ambient * (1 - sel);
        pose(card, {
          y: (1 - p) * 240 + bob + drop * 90,
          rx: (1 - p) * -32,
          ry: lerp(off * -7, 0, flat),
          z: lerp(-Math.abs(off) * 46, 0, flat) + (chosen ? 0 : -40 * sel),
          s: chosen ? 1 + 0.05 * sel : 1,
          o:
            Math.min(1, p * 2) *
            (chosen ? (exp > 0 ? 0 : 1) : (1 - 0.55 * sel) * (1 - drop)),
        });
        ring.style.opacity = chosen ? String(sel) : "0";
        if (chosen) meta.style.opacity = String(1 - tw(t, 2.12, 2.34));
      });

      // cursor glides in, clicks the first card
      const pc = tw(t, 1.05, 1.95, ease.inOutCubic);
      const tx = cx + 40,
        ty = cy + 40;
      const x = lerp(1580, tx, pc),
        y = lerp(990, ty, pc) - Math.sin(Math.PI * pc) * 90;
      const click = t > 2.0 && t < 2.18 ? 0.84 : 1;
      pose(cursor, {
        x,
        y,
        s: click,
        o: Math.min(tw(t, 0.95, 1.2), 1 - tw(t, 2.35, 2.6)),
      });
      const pr = tw(t, 2.0, 2.55);
      pose(ripple, {
        x: tx - 60,
        y: ty - 60,
        s: 0.2 + 1.3 * pr,
        o: t > 2.0 ? 1 - pr : 0,
      });

      // hero morph — the start rect matches the selected (scaled 1.05) card exactly
      const sw = W * 1.05,
        sh = H * 1.05;
      hero.style.visibility = exp > 0 ? "" : "hidden";
      hero.style.left = `${lerp(cx - sw / 2, 0, exp)}px`;
      hero.style.top = `${lerp(cy - sh / 2, 0, exp)}px`;
      hero.style.width = `${lerp(sw, 1920, exp)}px`;
      hero.style.height = `${lerp(sh, 1080, exp)}px`;
      hero.style.borderRadius = `${lerp(22, 0, exp)}px`;
      heroShade.style.opacity = String(tw(t, 2.7, 3.4));
      heroCardShade.style.opacity = String(1 - prog(exp, 0, 0.5));
      heroRing.style.opacity = String(1 - prog(exp, 0, 0.25));
      const pt = tw(t, 3.05, 3.75, ease.outQuint);
      pose(heroTitle, { y: (1 - pt) * 40, o: pt });
      const ps = tw(t, 3.2, 3.85, ease.outQuint);
      pose(heroSub, { y: (1 - ps) * 24, o: ps });
      chips.forEach((c, i) => {
        const p = tw(t, 3.35 + i * 0.07, 3.85 + i * 0.07, ease.outBack);
        pose(c, { y: (1 - p) * 20, s: 0.8 + 0.2 * p, o: Math.min(1, p * 2) });
      });
      cap(t, 0.15);
    },
  };
};
