import { el, img, pose } from "../dom";
import { ease, rng, tw } from "../timeline";
import type { SceneFactory } from "../types";

export const intro: SceneFactory = (ctx) => {
  const root = el("div", "scene bg-base");
  const R = rng(7);
  const motes = Array.from({ length: 38 }, () => ({
    x: R() * 1920,
    y: R() * 1080,
    size: 2 + R() * 4,
    speed: 18 + R() * 42,
    phase: R() * 6.28,
    hue: R(),
    e: el("div", "mote", root),
  }));
  for (const m of motes) {
    m.e.style.width = m.e.style.height = `${m.size}px`;
    if (m.hue > 0.6) m.e.classList.add("mote-warm");
  }

  const center = el("div", "intro-center", root);
  const mark = el("div", "intro-mark", center);
  const glow = el("div", "intro-glow", mark);
  mark.insertAdjacentHTML(
    "beforeend",
    `<svg class="intro-ring" viewBox="0 0 400 400"><defs><linearGradient id="introRing" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8b5cf6"/><stop offset=".6" stop-color="#d062e6"/><stop offset="1" stop-color="#ff8f6b"/></linearGradient></defs><circle cx="200" cy="200" r="186" fill="none" stroke="url(#introRing)" stroke-width="3" stroke-linecap="round" pathLength="1" stroke-dasharray="1 1"/></svg>`,
  );
  const ring = mark.querySelector("svg")!;
  const circle = mark.querySelector("circle")!;
  const icon = img(ctx.asset("icon.png"), "intro-icon", mark);

  const word = el("div", "intro-word", center);
  const letters = [..."Covel"].map((c) => {
    const s = el("span", "", word);
    s.textContent = c;
    return s;
  });
  const tag = el("div", "intro-tag", center, ...ctx.copy.intro.tag);

  return {
    id: "intro",
    dur: 3.4,
    root,
    update(t) {
      const fade = tw(t, 0, 1.2);
      for (const m of motes) {
        const y = (((m.y - t * m.speed) % 1080) + 1080) % 1080;
        const x = m.x + Math.sin(t * 0.9 + m.phase) * 14;
        pose(m.e, {
          x,
          y,
          o: fade * (0.25 + 0.35 * Math.sin(m.phase + t * 1.7) ** 2),
        });
      }
      circle.style.strokeDashoffset = String(
        1 - tw(t, 0.1, 1.3, ease.inOutCubic),
      );
      pose(ring, { r: -90 + t * 24 });
      const pi = tw(t, 0.35, 1.35, ease.spring);
      const po = tw(t, 0.35, 0.8);
      pose(icon, { s: 0.6 + 0.4 * pi, o: po, blur: (1 - po) * 14 });
      pose(glow, { s: 0.7 + 0.5 * tw(t, 0.4, 1.8), o: 0.9 * tw(t, 0.4, 1.2) });
      letters.forEach((l, i) => {
        const p = tw(t, 0.95 + i * 0.06, 1.75 + i * 0.06, ease.outQuint);
        pose(l, { y: (1 - p) * 70, o: p, blur: (1 - p) * 6 });
      });
      const pt = tw(t, 1.55, 2.25);
      pose(tag, { y: (1 - pt) * 16, o: pt });
      const q = tw(t, 2.75, 3.4, ease.inCubic);
      pose(center, { s: 1 + 0.1 * q, o: 1 - q, blur: q * 8 });
    },
  };
};
