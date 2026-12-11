import { caption, modePill } from "../components";
import { el, img, pose, words } from "../dom";
import { ease, hash01, lerp, prog, tw, window_ } from "../timeline";
import type { SceneFactory } from "../types";

// Pipeline stages and the moment each one lights up (scene-local seconds).
const STAGES = [
  { at: 2.3, chips: ["memory", "npc-graph", "world-time"] },
  { at: 2.75, chips: ["action-check"] },
  { at: 4.45, chips: ["narrator"] },
  { at: 6.35, chips: ["quests", "bag", "affinity", "world-ir"] },
  { at: 8.0, chips: ["validate", "persist"] },
];
const NODE_X = STAGES.map((_, i) => 40 + i * 362);

// Static icons: compile-time constants, never built from copy.
const D20_SVG = `<svg viewBox="-50 -50 100 100" width="74" height="74"><defs><linearGradient id="d20g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9b6bff"/><stop offset="1" stop-color="#ff8f6b"/></linearGradient></defs><polygon points="0,-46 40,-23 40,23 0,46 -40,23 -40,-23" fill="url(#d20g)" stroke="rgba(255,255,255,.55)" stroke-width="1.5"/><polygon points="0,-27 24,14 -24,14" fill="rgba(255,255,255,.12)" stroke="rgba(255,255,255,.45)" stroke-width="1.2"/><path d="M0,-46L0,-27M40,-23L24,14M40,23L24,14M0,46L24,14M0,46L-24,14M-40,23L-24,14M-40,-23L-24,14M-40,-23L0,-27M40,-23L0,-27" stroke="rgba(255,255,255,.3)" stroke-width="1"/></svg>`;
const SEND_SVG = `<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 12l15-7-5 15-3-6z" fill="currentColor"/></svg>`;

export const turn: SceneFactory = (ctx) => {
  const c = ctx.copy.turn;
  const ACTION = c.action;
  const root = el("div", "scene");
  const bg = img(ctx.asset("bronze-tomb-doors.webp"), "cover bg-img", root);
  el("div", "turn-shade", root);

  const win = el("div", "win", root);
  // header
  const head = el("div", "win-head", win);
  el("div", "win-title", head, ["i", "", "dot"], `${c.title} `, [
    "span",
    c.turnLabel,
  ]);
  const pill = modePill(head, ctx.copy.pill);
  pill.set(0);

  // pipeline
  const pipe = el("div", "pipe", win);
  el("div", "pipe-track", pipe).style.width = `${NODE_X[4]! - 39}px`;
  const fill = el("div", "pipe-fill", pipe);
  const head_ = el("div", "pipe-head", pipe);
  const nodes = STAGES.map((s, i) => {
    const n = el("div", "node", pipe);
    n.style.left = `${NODE_X[i]}px`;
    const dot = el("i", "node-dot", n);
    const pulse = el("i", "node-pulse", n);
    const label = el("span", "node-label", n, c.stages[i] ?? "");
    const row = el("div", "node-chips", n);
    const chips = s.chips.map((c) => el("span", "rt", row, c));
    return { dot, pulse, label, chips };
  });

  // story column
  const prev = el("div", "prev", win, c.previous);
  const bubble = el("div", "bubble", win, ACTION);

  const dice = el("div", "dice", win);
  const d20 = el("div", "d20", dice);
  d20.innerHTML = D20_SVG;
  const d20n = el("b", "d20-n", d20, "7");
  const flash = el("i", "d20-flash", dice);
  const diceMeta = el("div", "dice-meta", dice, ...c.diceMeta);
  const rolling = el("div", "dice-rolling", dice, c.rolling);
  const receipt = el("div", "receipt", dice);
  const parts = [
    ["r-k", c.ability],
    ["r-n", "19"],
    ["r-op", "+ 2"],
    ["r-op", "= 21"],
    ["r-dc", "vs DC 16"],
  ].map(([cls, text]) => el("span", cls!, receipt, text ?? ""));
  const badge = el("div", "badge", dice, c.success);

  const narLabel = el("div", "nar-label", win);
  const narLive = el("span", "nar-live", narLabel, ["i", ""], c.streaming);
  const narDone = el("span", "nar-done", narLabel, c.reviewed);
  const prose = el("div", "prose", win);
  const ws = words(prose, c.prose, ctx.copy.sep);

  const input = el("div", "input", win);
  const inputText = el("span", "input-text", input);
  const caret = el("i", "caret", input);
  const placeholder = el("span", "input-ph", input, c.placeholder);
  const send = el("div", "send", input);
  send.innerHTML = SEND_SVG;

  // side panels
  const quests = el("div", "panel p-quests", win);
  el("div", "panel-h", quests, `${c.quests} `, ["span", c.questsActive]);
  const qa = el("div", "q", quests);
  const qaBox = el("i", "q-box", qa);
  const qaText = el("span", "q-text", qa, c.questDone);
  const qaStrike = el("i", "q-strike", qaText);
  const qb = el("div", "q", quests);
  el("i", "q-box", qb);
  el("span", "q-text", qb, c.questNew);
  const qbNew = el("span", "tag-new", qb, c.newTag);

  const bag = el("div", "panel p-bag", win);
  const bagH = el("div", "panel-h", bag, `${c.bag} `, ["span", c.bagCount(4)]);
  const bagCount = bagH.querySelector("span")!;
  const items = el("div", "items", bag);
  for (const it of c.items) el("span", "item", items, it);
  const key = el("span", "item item-new", items, c.newItem);

  const aff = el("div", "panel p-aff", win);
  el("div", "panel-h", aff, c.affinity);
  const who = el("div", "who", aff);
  img(ctx.asset("sister-wren.webp"), "avatar", who);
  el("div", "who-name", who, c.companion, ["span", c.companionNote]);
  const val = el("b", "aff-val", who, "42");
  const track = el("div", "aff-track", aff);
  const affFill = el("i", "aff-fill", track);
  const plus = el("div", "aff-plus", aff, "+8");

  const toast = el("div", "toast", win, ["i", "✓"], ` ${c.toast} `, [
    "span",
    c.toastNote,
  ]);

  const capA = caption(root, c.kickerA, c.titleA, ctx.copy.sep);
  const capB = caption(root, c.kickerB, c.titleB, ctx.copy.sep);

  return {
    id: "turn",
    dur: 9.6,
    root,
    brand: true,
    update(t) {
      pose(bg, { s: 1.1 - 0.05 * (t / 9.6) * ctx.ambient });
      const pw = tw(t, 0.1, 0.95, ease.outQuint);
      pose(win, { y: (1 - pw) * 70, s: 0.975 + 0.025 * pw, o: pw });

      // pipeline fill travels node to node
      let fx = 46;
      STAGES.forEach((s, i) => {
        fx = lerp(
          fx,
          NODE_X[i]! + 7,
          tw(t, s.at - 0.35, s.at, ease.inOutCubic),
        );
      });
      fill.style.width = `${fx - 46}px`;
      const moving = STAGES.some((s) => t > s.at - 0.35 && t < s.at);
      pose(head_, {
        x: fx - 10,
        o:
          t > STAGES[0]!.at - 0.35 && t < STAGES[4]!.at + 0.3
            ? moving
              ? 1
              : 0.4
            : 0,
      });
      nodes.forEach((n, i) => {
        const s = STAGES[i]!;
        const on = tw(t, s.at - 0.05, s.at + 0.25, ease.outBack);
        pose(n.dot, {
          s: 1 + 0.35 * on - 0.35 * tw(t, s.at + 0.25, s.at + 0.5),
          o: 1,
        });
        n.dot.classList.toggle("on", t >= s.at - 0.05);
        n.label.style.opacity = String(
          lerp(0.45, 1, prog(t, s.at - 0.05, s.at + 0.2)),
        );
        const next = STAGES[i + 1]?.at ?? 99;
        const current = t >= s.at && t < next;
        const ph = ((t - s.at) * 1.4) % 1;
        pose(n.pulse, { s: 1 + ph * 1.8, o: current ? (1 - ph) * 0.8 : 0 });
        n.chips.forEach((c, j) => {
          const p = tw(
            t,
            s.at + 0.05 + j * 0.07,
            s.at + 0.45 + j * 0.07,
            ease.outBack,
          );
          pose(c, { y: (1 - p) * 10, s: 0.7 + 0.3 * p, o: Math.min(1, p * 2) });
        });
      });

      // typing
      const typed = Math.floor(prog(t, 0.6, 1.8) * ACTION.length);
      const sent = t >= 1.95;
      inputText.textContent = sent ? "" : ACTION.slice(0, typed);
      placeholder.style.opacity = String(
        sent ? tw(t, 2.3, 2.6) * 0.5 : typed > 0 ? 0 : 0.5,
      );
      const typing = typed > 0 && typed < ACTION.length;
      caret.style.opacity =
        !sent && t > 0.4 && (typing || Math.floor(t * 2.4) % 2 === 0)
          ? "1"
          : "0";
      pose(send, {
        s:
          t > 1.86 && t < 2.02
            ? 0.86
            : 1 + 0.08 * window_(t, 1.6, 1.95, 0.1, 0.1),
      });
      send.classList.toggle("hot", typed >= ACTION.length && !sent);
      const pb = tw(t, 1.95, 2.5, ease.outQuint);
      pose(bubble, {
        y: (1 - pb) * 372,
        s: 0.94 + 0.06 * pb,
        o: Math.min(1, pb * 3),
      });
      prev.style.opacity = String(0.55 * tw(t, 0.3, 0.9));

      // dice
      const pd = tw(t, 2.7, 3.05, ease.outBack);
      pose(dice, { y: (1 - pd) * 24, o: Math.min(1, pd * 2) });
      const spin = tw(t, 2.8, 3.75, ease.outCubic);
      const landed = t >= 3.75;
      const pop = landed ? 1 - tw(t, 3.75, 4.15) : 0;
      pose(d20, {
        r: (1 - spin) * 840,
        s: 1 + 0.28 * pop,
        y: landed
          ? 0
          : -Math.abs(Math.sin(spin * Math.PI * 3)) * 18 * (1 - spin),
      });
      d20n.textContent = landed
        ? "19"
        : String(1 + Math.floor(hash01(Math.floor(t * 16)) * 20));
      pose(d20n, { r: -((1 - spin) * 840) });
      const pf = tw(t, 3.75, 4.3);
      pose(flash, { s: 0.6 + pf * 1.6, o: landed ? (1 - pf) * 0.9 : 0 });
      rolling.style.opacity = String(landed ? 0 : 0.7);
      parts.forEach((p, i) => {
        const q = tw(t, 3.8 + i * 0.08, 4.15 + i * 0.08, ease.outQuint);
        pose(p, { y: (1 - q) * 12, o: q });
      });
      diceMeta.style.opacity = String(0.6 * tw(t, 2.8, 3.2));
      const pg = tw(t, 4.2, 4.55, ease.outBack);
      pose(badge, { s: 0.5 + 0.5 * pg, o: Math.min(1, pg * 2) });

      // narration streams word by word, then is marked reviewed
      ws.forEach((w, i) => {
        const s = 4.55 + i * 0.05;
        const p = tw(t, s, s + 0.32);
        pose(w, { y: (1 - p) * 6, o: p, blur: (1 - p) * 5 });
      });
      const done = t > 6.5;
      narLabel.style.opacity = String(tw(t, 4.4, 4.7));
      narLive.style.display = done ? "none" : "";
      narDone.style.display = done ? "" : "none";
      (narLive.firstElementChild as HTMLElement).style.opacity = String(
        0.35 + 0.65 * Math.sin(t * 9) ** 2,
      );

      // panels update during Extract
      quests.classList.toggle("lit", window_(t, 6.5, 7.6) > 0.5);
      const pq = tw(t, 6.55, 6.85, ease.outBack);
      pose(qaBox, { s: 1 + 0.3 * Math.sin(Math.PI * prog(t, 6.55, 6.85)) });
      qaBox.classList.toggle("done", t >= 6.6);
      qaStrike.style.transform = `scaleX(${tw(t, 6.65, 7.0, ease.inOutCubic)})`;
      qaText.style.opacity = String(lerp(1, 0.5, pq));
      const pn = tw(t, 6.8, 7.2, ease.outQuint);
      pose(qb, { y: (1 - pn) * 16, o: pn });
      pose(qbNew, {
        s: 0.6 + 0.4 * tw(t, 7.0, 7.3, ease.outBack),
        o: tw(t, 7.0, 7.2),
      });

      bag.classList.toggle("lit", window_(t, 7.0, 8.0) > 0.5);
      const pk = tw(t, 7.05, 7.5, ease.outBack);
      pose(key, {
        s: 0.6 + 0.4 * pk,
        y: (1 - pk) * 14,
        o: Math.min(1, pk * 2),
      });
      bagCount.textContent = c.bagCount(t >= 7.1 ? 5 : 4);

      aff.classList.toggle("lit", window_(t, 7.3, 8.4) > 0.5);
      const pa = tw(t, 7.35, 7.95, ease.inOutCubic);
      affFill.style.width = `${lerp(42, 50, pa)}%`;
      val.textContent = String(Math.round(lerp(42, 50, pa)));
      const pp = prog(t, 7.35, 8.3);
      pose(plus, { y: -pp * 34, o: t > 7.35 ? Math.sin(Math.PI * pp) : 0 });

      const pt = tw(t, 8.05, 8.5, ease.outBack);
      pose(toast, { y: (1 - pt) * 30, o: Math.min(1, pt * 2) });

      capA(t, 0.2, 6.0);
      capB(t, 6.3);
    },
  };
};
