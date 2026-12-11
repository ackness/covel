// Pure time helpers. Every visual is a function of scene-local time t (seconds),
// so any frame can be rendered in any order with identical output.

export const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
/** Linear progress of t through [a, b], clamped to 0..1. */
export const prog = (t: number, a: number, b: number) =>
  clamp((t - a) / (b - a));

export type Ease = (p: number) => number;
export const ease = {
  linear: (p: number) => p,
  inCubic: (p: number) => p * p * p,
  outCubic: (p: number) => 1 - (1 - p) ** 3,
  inOutCubic: (p: number) => (p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2),
  outQuint: (p: number) => 1 - (1 - p) ** 5,
  inOutQuint: (p: number) =>
    p < 0.5 ? 16 * p ** 5 : 1 - (-2 * p + 2) ** 5 / 2,
  outExpo: (p: number) => (p >= 1 ? 1 : 1 - 2 ** (-10 * p)),
  outBack: (p: number) => {
    const s = 1.70158;
    return 1 + (s + 1) * (p - 1) ** 3 + s * (p - 1) ** 2;
  },
  /** Damped spring: overshoots once, settles by p = 1. */
  spring: (p: number) =>
    p >= 1 ? 1 : 1 - Math.exp(-6.5 * p) * Math.cos(9.5 * p),
} satisfies Record<string, Ease>;

/** Eased progress of t through [a, b]. */
export const tw = (t: number, a: number, b: number, e: Ease = ease.outCubic) =>
  e(prog(t, a, b));

/** Fade in over [a, a+fi], hold, fade out over [b-fo, b]. */
export const window_ = (
  t: number,
  a: number,
  b: number,
  fi = 0.35,
  fo = 0.35,
) => Math.min(tw(t, a, a + fi), 1 - tw(t, b - fo, b, ease.inCubic));

/** Deterministic PRNG (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let x = a;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
/** Stable hash of an integer to 0..1. */
export const hash01 = (n: number) => rng(n * 9973 + 17)();
