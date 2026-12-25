(() => {
  const root = document.documentElement;
  const saved = localStorage.getItem("covel-docs-mode");
  if (saved === "light" || saved === "dark") root.dataset.mode = saved;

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
      localStorage.setItem("covel-docs-mode", next);
      syncMode();
    });
  }

  const menuBtn = document.querySelector(".menu-toggle");
  const nav = document.getElementById("docs-nav");
  if (menuBtn && nav) {
    menuBtn.addEventListener("click", () => {
      const open = nav.classList.toggle("open");
      menuBtn.setAttribute("aria-expanded", String(open));
    });
  }
})();
