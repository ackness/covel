/** Inline content: plain text, or `[tag, text, class?]` for a styled run. */
export type Inline =
  | string
  | readonly [tag: keyof HTMLElementTagNameMap, text: string, cls?: string];

/** Creates an element. Content is always text; styled runs become child elements. */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  parent?: HTMLElement | SVGElement,
  ...content: readonly Inline[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const part of content) {
    if (typeof part === "string") e.append(part);
    else el(part[0], part[2] ?? "", e, part[1]);
  }
  parent?.appendChild(e);
  return e;
}

export function img(src: string, cls: string, parent: HTMLElement) {
  const i = el("img", cls, parent);
  i.src = src;
  i.decoding = "sync";
  i.draggable = false;
  return i;
}

export interface Pose {
  x?: number;
  y?: number;
  z?: number;
  s?: number;
  sx?: number;
  sy?: number;
  r?: number;
  rx?: number;
  ry?: number;
  o?: number;
  blur?: number;
}

/** Writes a pose as transform / opacity / filter. Hidden elements skip painting. */
export function pose(e: HTMLElement | SVGElement, p: Pose) {
  const s = p.s ?? 1;
  const t =
    `translate3d(${p.x ?? 0}px,${p.y ?? 0}px,${p.z ?? 0}px)` +
    (p.rx ? ` rotateX(${p.rx}deg)` : "") +
    (p.ry ? ` rotateY(${p.ry}deg)` : "") +
    (p.r ? ` rotate(${p.r}deg)` : "") +
    ` scale(${(p.sx ?? 1) * s},${(p.sy ?? 1) * s})`;
  e.style.transform = t;
  const o = p.o ?? 1;
  e.style.opacity = String(o);
  e.style.visibility = o <= 0.002 ? "hidden" : "";
  e.style.filter = p.blur && p.blur > 0.05 ? `blur(${p.blur}px)` : "";
}

/** Splits text into word spans (for streamed / staggered reveals). */
export function words(
  parent: HTMLElement,
  units: readonly string[],
  sep = " ",
  cls = "wd",
) {
  // Separators live between the inline-block spans so lines can still wrap.
  return units.map((w, i) => {
    if (i > 0 && sep) parent.append(sep);
    const s = el("span", cls, parent);
    s.textContent = w;
    return s;
  });
}
