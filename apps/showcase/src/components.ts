import { el, pose } from "./dom";
import { ease, lerp, tw } from "./timeline";

/** Kicker + serif headline. Wrap words in *stars* for the gradient italic accent. */
export function caption(
  parent: HTMLElement,
  kicker: string,
  title: string,
  sep = " ",
) {
  const box = el("div", "cap", parent);
  const k = el("div", "cap-k", box);
  k.textContent = kicker;
  const line = el("div", "cap-t", box);
  const ws: HTMLElement[] = [];
  let accent = false;
  for (const raw of title.split(" ")) {
    const opens = raw.startsWith("*");
    const word = raw.replace(/\*/g, "");
    if (opens) accent = true;
    const mask = el("span", "w", line);
    const inner = el("span", accent ? "acc" : "", mask);
    inner.textContent = word;
    ws.push(inner);
    if (sep) line.append(sep);
    if (raw.endsWith("*")) accent = false;
  }
  return (t: number, tin: number, tout = 1e9) => {
    const out = tw(t, tout, tout + 0.4, ease.inCubic);
    const pk = tw(t, tin, tin + 0.5);
    pose(k, { x: (1 - pk) * -24, o: pk * (1 - out) });
    ws.forEach((w, i) => {
      const p = tw(
        t,
        tin + 0.1 + i * 0.045,
        tin + 0.8 + i * 0.045,
        ease.outQuint,
      );
      pose(w, {
        y: (1 - p) * 84 - out * 24,
        o: Math.min(1, p * 1.6) * (1 - out),
      });
    });
  };
}

/** The Read | Stage segmented toggle. set(0) = Read, set(1) = Stage. */
export function modePill(parent: HTMLElement, labels: [string, string]) {
  const root = el("div", "pill", parent);
  const knob = el("div", "pill-knob", root);
  const a = el("span", "pill-opt", root, labels[0]);
  const b = el("span", "pill-opt", root, labels[1]);
  return {
    root,
    set(p: number) {
      knob.style.transform = `translateX(${lerp(0, 92, p)}px)`;
      a.style.opacity = String(lerp(1, 0.5, p));
      b.style.opacity = String(lerp(0.5, 1, p));
    },
  };
}

export const ICON = (src: string) =>
  `<img src="${src}" alt="" draggable="false">`;
