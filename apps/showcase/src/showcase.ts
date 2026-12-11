import { el, img, pose } from "./dom";
import { compose } from "./scenes/compose";
import { intro } from "./scenes/intro";
import { outro } from "./scenes/outro";
import { stageMode } from "./scenes/stage";
import { turn } from "./scenes/turn";
import { worlds } from "./scenes/worlds";
import { ease, prog } from "./timeline";
import type { Ctx, Scene, SceneFactory } from "./types";

/** Seconds that neighbouring scenes overlap (cross-dissolve). */
export const OVERLAP = 0.6;

const FACTORIES: Record<string, SceneFactory> = {
  intro,
  worlds,
  turn,
  stage: stageMode,
  compose,
  outro,
};

/** Named cuts. "full" is the website film; "readme" is the short GIF loop. */
export const CUTS: Record<string, string[]> = {
  full: ["intro", "worlds", "turn", "stage", "compose", "outro"],
  readme: ["worlds", "turn", "stage", "outro"],
  turn: ["turn"],
  stage: ["stage"],
};

export function buildShowcase(stage: HTMLElement, cut: string[], ctx: Ctx) {
  const scenes: { scene: Scene; start: number }[] = [];
  let cursor = 0;
  for (const id of cut) {
    const f = FACTORIES[id];
    if (!f) throw new Error(`unknown scene: ${id}`);
    const scene = f(ctx);
    stage.appendChild(scene.root);
    scenes.push({ scene, start: cursor });
    cursor += scene.dur - OVERLAP;
  }
  const duration = cursor + OVERLAP;

  const brand = el("div", "brand", stage);
  img(ctx.asset("icon.png"), "", brand);
  el("span", "", brand, "Covel");

  function seek(t: number) {
    t = Math.min(Math.max(t, 0), duration - 1e-6);
    let brandO = 0;
    scenes.forEach(({ scene, start }, i) => {
      const local = t - start;
      const active = local >= 0 && local < scene.dur;
      scene.root.style.display = active ? "" : "none";
      if (!active) return;
      scene.update(local);
      const first = i === 0,
        last = i === scenes.length - 1;
      if (!scene.customEnter)
        scene.root.style.opacity = first
          ? "1"
          : String(ease.inOutCubic(prog(local, 0, OVERLAP)));
      if (scene.brand) {
        const fin = first ? 1 : prog(local, 0, OVERLAP);
        const fout = last ? 1 : 1 - prog(local, scene.dur - OVERLAP, scene.dur);
        brandO += Math.min(fin, fout);
      }
    });
    pose(brand, { o: Math.min(1, brandO) });
  }

  return {
    duration,
    seek,
    scenes: scenes.map(({ scene, start }) => ({
      id: scene.id,
      start,
      dur: scene.dur,
    })),
  };
}
