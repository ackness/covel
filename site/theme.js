(() => {
  const root = document.documentElement;
  root.classList.add("js");
  try {
    const saved = localStorage.getItem("covel-docs-mode") || localStorage.getItem("covel-site:theme");
    if (saved === "light" || saved === "dark") root.dataset.mode = saved;
  } catch {}

  const init = () => {
    const modeBtn = document.querySelector(".mode-toggle");
    const syncMode = () => {
      if (!modeBtn) return;
      const isDark = root.dataset.mode !== "light";
      modeBtn.textContent = isDark ? modeBtn.dataset.light || "Light" : modeBtn.dataset.dark || "Dark";
    };
    syncMode();
    if (modeBtn) {
      modeBtn.addEventListener("click", () => {
        const next = root.dataset.mode === "light" ? "dark" : "light";
        root.dataset.mode = next;
        try {
          localStorage.setItem("covel-docs-mode", next);
          localStorage.setItem("covel-site:theme", next);
        } catch {}
        syncMode();
      });
    }

    const menuBtn = document.querySelector(".menu-toggle");
    const targetId = menuBtn?.getAttribute("aria-controls");
    const nav = targetId ? document.getElementById(targetId) : null;
    if (menuBtn && nav) {
      root.classList.add("has-menu");
      menuBtn.addEventListener("click", () => {
        const open = nav.classList.toggle("open");
        menuBtn.setAttribute("aria-expanded", String(open));
      });
      nav.addEventListener("click", (ev) => {
        if (ev.target instanceof Element && ev.target.closest("a") && nav.classList.contains("open")) {
          nav.classList.remove("open");
          menuBtn.setAttribute("aria-expanded", "false");
        }
      });
    }

    // Docs progressive enhancement: copy buttons on fenced code blocks + active TOC indicator.
    if (root.dataset.page === "docs") {
      const copyLabel = root.dataset.copyLabel || "Copy";
      const copiedLabel = root.dataset.copiedLabel || "Copied";
      for (const pre of document.querySelectorAll(".prose pre")) {
        const code = pre.querySelector("code");
        if (!code) continue;
        pre.classList.add("has-copy");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "doc-copy-btn";
        btn.textContent = copyLabel;
        btn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(code.textContent || "");
            btn.textContent = copiedLabel;
            window.setTimeout(() => { btn.textContent = copyLabel; }, 1600);
          } catch {}
        });
        pre.appendChild(btn);
      }

      const tocLinks = [...document.querySelectorAll('.toc a[href^="#"]')];
      const headings = tocLinks
        .map((a) => ({ a, el: document.getElementById(a.getAttribute("href")?.slice(1) || "") }))
        .filter((x) => x.el);
      if (headings.length > 0 && "IntersectionObserver" in window) {
        const setActive = (id) => {
          for (const item of headings) item.a.classList.toggle("active", item.el.id === id);
        };
        const io = new IntersectionObserver(
          (entries) => {
            const hit = entries.find((e) => e.isIntersecting);
            if (hit) setActive(hit.target.id);
          },
          { rootMargin: "-72px 0px -70% 0px", threshold: 0 },
        );
        for (const item of headings) io.observe(item.el);
      }
    }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
