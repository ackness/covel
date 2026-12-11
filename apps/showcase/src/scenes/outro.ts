import { el, img, pose } from "../dom";
import { ease, tw } from "../timeline";
import type { SceneFactory } from "../types";

export const outro: SceneFactory = (ctx) => {
  const root = el("div", "scene bg-base");
  const col = el("div", "outro", root);
  const icon = img(ctx.asset("icon.png"), "outro-icon", col);
  const word = el("div", "outro-word", col, "Covel");
  const sheen = el("i", "sheen", word);
  const tag = el("div", "outro-tag", col, ctx.copy.outro.tag);
  const links = el("div", "outro-links", col);
  const ls = ["covel.cc", "demo.covel.cc", "github.com/ackness/covel"].map(
    (l) => el("span", "", links, l),
  );
  const fine = el("div", "outro-fine", col, ctx.copy.outro.fine);

  return {
    id: "outro",
    dur: 3.9,
    root,
    update(t) {
      const pi = tw(t, 0.15, 1.05, ease.spring);
      pose(icon, {
        s: 0.6 + 0.4 * pi,
        o: tw(t, 0.15, 0.5),
        r: (1 - Math.min(1, pi)) * -12,
      });
      const pw = tw(t, 0.35, 1.05, ease.outQuint);
      pose(word, { y: (1 - pw) * 40, o: pw });
      pose(sheen, { x: -400 + 1200 * tw(t, 0.9, 1.9, ease.inOutCubic) });
      const pt = tw(t, 0.6, 1.2, ease.outQuint);
      pose(tag, { y: (1 - pt) * 20, o: pt });
      ls.forEach((l, i) => {
        const p = tw(t, 0.85 + i * 0.09, 1.35 + i * 0.09, ease.outBack);
        pose(l, { y: (1 - p) * 16, s: 0.85 + 0.15 * p, o: Math.min(1, p * 2) });
      });
      pose(fine, { o: 0.6 * tw(t, 1.2, 1.7) });
      const q = tw(t, 3.15, 3.9, ease.inOutCubic);
      pose(col, { o: 1 - q, s: 1 - 0.03 * q });
    },
  };
};
