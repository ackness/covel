// Copies the artwork and the Chinese display face this film uses from the
// repository into public/assets (gitignored), so the film never drifts from
// the shipped worlds.
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(root, "../..");
const out = join(root, "public", "assets");
mkdirSync(out, { recursive: true });

const files = {
  "icon.png": "apps/site/public/icon.png",
  "world-haruka-academy.webp": "apps/site/public/worlds/haruka-academy.webp",
  "world-mistport.webp": "apps/site/public/worlds/mistport.webp",
  "world-last-train.webp": "apps/site/public/worlds/last-train.webp",
  "lantern-barrow-hero.webp":
    "worlds/lantern-barrow/assets/gallery/lantern-barrow-hero.webp",
  "bronze-tomb-doors.webp":
    "worlds/lantern-barrow/assets/gallery/bronze-tomb-doors.webp",
  "sister-wren.webp":
    "worlds/lantern-barrow/assets/portraits/sister-wren.webp",
  "seawall-night.webp":
    "worlds/haruka-academy/assets/scenes/sakurazaka-seawall-night.webp",
  "mio.webp": "worlds/haruka-academy/assets/portraits/kamishiro-mio.webp",
  "zcool-xiaowei.woff2":
    "apps/web/node_modules/@fontsource/zcool-xiaowei/files/zcool-xiaowei-chinese-simplified-400-normal.woff2",
};
for (const [name, src] of Object.entries(files))
  copyFileSync(join(repo, src), join(out, name));
console.log(`[showcase] copied ${Object.keys(files).length} assets`);
