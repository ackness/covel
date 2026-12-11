import { caption, modePill } from "../components";
import { el, img, pose } from "../dom";
import { ease, lerp, prog, rng, tw } from "../timeline";
import type { SceneFactory } from "../types";

export const stageMode: SceneFactory = (ctx) => {
  const c = ctx.copy.stage;
  const LINE = c.line;
  const root = el("div", "scene");
  const bg = img(ctx.asset("seawall-night.webp"), "cover bg-img", root);
  el("div", "stage-shade", root);

  const R = rng(42);
  const petals = Array.from({ length: 22 }, () => ({
    x: R() * 2200,
    y: R() * 1080,
    vx: 40 + R() * 70,
    vy: 60 + R() * 70,
    r: R() * 360,
    vr: 40 + R() * 120,
    s: 0.6 + R() * 0.8,
    e: el("i", "petal", root),
  }));

  const mio = img(ctx.asset("mio.webp"), "sprite", root);
  const pill = modePill(root, ctx.copy.pill);
  pill.root.classList.add("stage-pill");

  const choices = el("div", "choices", root);
  const opts = c.choices.map((label, i) =>
    el("div", "choice", choices, ["kbd", String(i + 1)], label),
  );

  const box = el("div", "vn-box", root);
  const name = el("div", "vn-name", box, c.speaker);
  const text = el("div", "vn-text", box);
  const say = el("span", "", text);
  const caret = el("i", "vn-caret", text);
  const more = el("i", "vn-more", box, "▼");

  const edge = el("i", "wipe-edge", root);
  const cap = caption(root, c.kicker, c.title, ctx.copy.sep);

  return {
    id: "stage",
    dur: 5.4,
    root,
    brand: true,
    customEnter: true,
    update(t) {
      // diagonal wipe entrance
      const pw = tw(t, 0, 0.85, ease.inOutCubic);
      const xt = lerp(2300, -420, pw);
      root.style.clipPath =
        pw >= 1
          ? ""
          : `polygon(${xt}px 0, 2400px 0, 2400px 1080px, ${xt - 320}px 1080px)`;
      edge.style.transform = `translate(${xt - 160}px, 540px) rotate(16.5deg)`;
      edge.style.opacity = pw > 0 && pw < 1 ? "1" : "0";

      pose(bg, {
        s: 1.12 - 0.06 * (t / 5.4) * ctx.ambient,
        x: -20 * (t / 5.4) * ctx.ambient,
      });
      for (const p of petals) {
        const x = ((((p.x - t * p.vx) % 2200) + 2200) % 2200) - 140;
        const y = ((((p.y + t * p.vy) % 1180) + 1180) % 1180) - 80;
        pose(p.e, {
          x: x + Math.sin(t * 1.6 + p.r) * 24,
          y,
          r: p.r + t * p.vr,
          s: p.s,
          o: 0.85,
        });
      }

      pill.set(tw(t, 0.35, 0.8, ease.inOutCubic));
      pose(pill.root, { o: tw(t, 0.2, 0.5) });

      const pm = tw(t, 0.45, 1.35, ease.outQuint);
      const breath = 1 + 0.006 * Math.sin(t * 2.3) * ctx.ambient;
      pose(mio, { x: (1 - pm) * 160, o: pm, sy: breath });

      const pbx = tw(t, 0.9, 1.35, ease.outQuint);
      pose(box, { y: (1 - pbx) * 40, o: pbx });
      pose(name, { x: (1 - tw(t, 1.0, 1.4, ease.outBack)) * -20 });
      const n = Math.floor(prog(t, 1.35, 3.0) * LINE.length);
      say.textContent = LINE.slice(0, n);
      const done = n >= LINE.length;
      caret.style.opacity = !done && t > 1.3 ? "1" : "0";
      pose(more, { y: Math.sin(t * 6) * 4, o: done ? tw(t, 3.0, 3.2) : 0 });

      opts.forEach((o, i) => {
        const p = tw(t, 3.15 + i * 0.09, 3.65 + i * 0.09, ease.outQuint);
        const hover = i === 1 ? tw(t, 4.05, 4.3, ease.outCubic) : 0;
        const press = i === 1 && t > 4.5 && t < 4.66 ? 0.97 : 1;
        pose(o, { x: (1 - p) * -40 + hover * 12, s: press, o: p });
        o.classList.toggle("hot", hover > 0.5);
      });
      cap(t, 0.65);
    },
  };
};
