import "@fontsource-variable/fraunces";
import "@fontsource-variable/fraunces/wght-italic.css";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles.css";
import { COPY, type Lang } from "./copy";
import { buildShowcase, CUTS } from "./showcase";

const q = new URLSearchParams(location.search);
const cutName = q.get("cut") ?? "full";
const render = q.has("render");
const ambient = Number(q.get("ambient") ?? 1);
const lang: Lang = q.get("lang") === "zh" ? "zh" : "en";
document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";

const stage = document.getElementById("stage")!;
const show = buildShowcase(stage, CUTS[cutName] ?? CUTS.full!, {
  ambient,
  copy: COPY[lang],
  asset: (name) => `${import.meta.env.BASE_URL}assets/${name}`,
});

function fit() {
  const bar = render ? 0 : 64;
  const s = Math.min(innerWidth / 1920, (innerHeight - bar) / 1080);
  stage.style.transform = `scale(${s})`;
  if (!render) stage.style.left = `${(innerWidth - 1920 * s) / 2}px`;
}
addEventListener("resize", fit);
fit();

const ready = (async () => {
  if (lang === "zh") {
    const face = new FontFace(
      "ZCOOL XiaoWei",
      `url(${import.meta.env.BASE_URL}assets/zcool-xiaowei.woff2)`,
    );
    document.fonts.add(await face.load());
  }
  await document.fonts.ready;
  await Promise.all(
    [...document.images].map((i) => i.decode().catch(() => undefined)),
  );
  show.seek(0);
})();

declare global {
  interface Window {
    __showcase: {
      duration: number;
      seek(t: number): void;
      ready: Promise<void>;
      scenes: typeof show.scenes;
    };
  }
}
window.__showcase = {
  duration: show.duration,
  seek: show.seek,
  ready,
  scenes: show.scenes,
};

if (render) document.body.classList.add("render");
else void ready.then(() => player(Number(q.get("t") ?? 0)));

function player(t0: number) {
  const bar = document.getElementById("bar")!;
  bar.hidden = false;
  const play = bar.querySelector<HTMLButtonElement>("#play")!;
  const scrub = bar.querySelector<HTMLInputElement>("#scrub")!;
  const time = bar.querySelector<HTMLSpanElement>("#time")!;
  const cut = bar.querySelector<HTMLSelectElement>("#cut")!;
  const marks = bar.querySelector<HTMLDivElement>("#marks")!;
  for (const name of Object.keys(CUTS))
    cut.add(new Option(name, name, false, name === cutName));
  cut.onchange = () => {
    q.set("cut", cut.value);
    q.delete("t");
    location.search = q.toString();
  };
  scrub.max = String(show.duration);
  for (const s of show.scenes) {
    const m = document.createElement("i");
    m.style.left = `${(s.start / show.duration) * 100}%`;
    m.title = s.id;
    marks.appendChild(m);
  }
  let t = t0,
    playing = !q.has("t"),
    last = performance.now();
  const draw = () => {
    show.seek(t);
    scrub.value = String(t);
    time.textContent = `${t.toFixed(2)} / ${show.duration.toFixed(2)}s`;
    play.textContent = playing ? "❚❚" : "▶";
  };
  const loop = (now: number) => {
    if (playing) t = (t + (now - last) / 1000) % show.duration;
    last = now;
    draw();
    requestAnimationFrame(loop);
  };
  play.onclick = () => (playing = !playing);
  scrub.oninput = () => {
    playing = false;
    t = Number(scrub.value);
  };
  addEventListener("keydown", (e) => {
    if (e.code === "Space") {
      playing = !playing;
      e.preventDefault();
    }
    if (e.code === "ArrowRight")
      t = Math.min(show.duration, t + (e.shiftKey ? 1 : 1 / 60));
    if (e.code === "ArrowLeft") t = Math.max(0, t - (e.shiftKey ? 1 : 1 / 60));
  });
  requestAnimationFrame(loop);
}
