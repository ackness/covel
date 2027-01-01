(() => {
  const root = document.documentElement;
  if (root.dataset.page !== "home") return;

  const reduced = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // 1. Sticky nav active section indicator
  const navLinks = [...document.querySelectorAll('.header-nav a[href^="#"]')];
  const sectionIds = navLinks.map((a) => a.getAttribute("href").slice(1));
  if (sectionIds.length > 0) {
    const syncNav = () => {
      let current = sectionIds[0];
      for (const id of sectionIds) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= 160) current = id;
      }
      for (const a of navLinks) {
        if (a.getAttribute("href") === `#${current}`) a.setAttribute("aria-current", "location");
        else a.removeAttribute("aria-current");
      }
    };
    syncNav();
    window.addEventListener("scroll", syncNav, { passive: true });
  }

  const wireTabs = (tabs, onSelect) => {
    tabs.forEach((tab, i) => {
      tab.addEventListener("click", () => onSelect(i));
      tab.addEventListener("keydown", (ev) => {
        let next;
        switch (ev.key) {
          case "ArrowRight": next = i + 1; break;
          case "ArrowLeft": next = i - 1; break;
          case "Home": next = 0; break;
          case "End": next = tabs.length - 1; break;
          default: return;
        }
        ev.preventDefault();
        const idx = (next + tabs.length) % tabs.length;
        onSelect(idx);
        tabs[idx].focus();
      });
    });
  };

  // 2. Hero mode showcase tabs + plugin rack highlighting + optional autoplay
  const hero = document.getElementById("top");
  const modeTabs = [...document.querySelectorAll("[data-mode-tab]")];
  const modeWords = [...document.querySelectorAll(".mode-word[data-visual]")];
  const modeDescs = [...document.querySelectorAll(".hero-desc[data-visual]")];
  const modeScenes = [...document.querySelectorAll(".preview-scene[data-visual]")];
  const rackChips = [...document.querySelectorAll(".rack-chip[data-plugin]")];
  const pauseBtn = document.querySelector(".showcase-pause");
  const frameIndex = document.querySelector(".preview-index");
  const frameTitle = document.querySelector(".preview-title");
  const rackPack = document.querySelector(".rack-pack-label");

  if (hero && modeTabs.length > 0) {
    let activeIdx = 0;
    let paused = reduced();
    let hovered = false;
    let focused = false;
    let timer;

    const applyMode = (idx) => {
      activeIdx = (idx + modeTabs.length) % modeTabs.length;
      const tab = modeTabs[activeIdx];
      const visual = tab.dataset.modeTab;
      const lit = new Set((tab.dataset.plugins || "").split(",").filter(Boolean));
      hero.dataset.visual = visual;
      modeTabs.forEach((t, i) => {
        t.setAttribute("aria-selected", String(i === activeIdx));
        t.tabIndex = i === activeIdx ? 0 : -1;
      });
      for (const el of [...modeWords, ...modeDescs, ...modeScenes]) {
        const active = el.dataset.visual === visual;
        el.dataset.active = String(active);
        el.setAttribute("aria-hidden", String(!active));
      }
      for (const chip of rackChips) chip.dataset.lit = String(lit.has(chip.dataset.plugin));
      if (frameIndex) frameIndex.textContent = `${String(activeIdx + 1).padStart(2, "0")} / ${String(modeTabs.length).padStart(2, "0")}`;
      if (frameTitle && tab.dataset.title) frameTitle.textContent = tab.dataset.title;
      if (rackPack && tab.dataset.pack) rackPack.textContent = tab.dataset.pack;
    };

    const stopTimer = () => { if (timer) { window.clearInterval(timer); timer = undefined; } };
    const startTimer = () => {
      stopTimer();
      if (paused || hovered || focused || reduced()) return;
      timer = window.setInterval(() => applyMode(activeIdx + 1), 6500);
    };
    const syncPauseBtn = () => {
      if (!pauseBtn) return;
      pauseBtn.setAttribute("aria-pressed", String(paused));
      pauseBtn.setAttribute("aria-label", paused ? (pauseBtn.dataset.play || "Play") : (pauseBtn.dataset.pause || "Pause"));
      pauseBtn.textContent = paused ? "▶" : "❚❚";
    };

    wireTabs(modeTabs, (i) => { paused = true; stopTimer(); syncPauseBtn(); applyMode(i); });
    const showcaseFrame = document.querySelector(".showcase-frame");
    if (showcaseFrame) {
      showcaseFrame.addEventListener("mouseenter", () => { hovered = true; stopTimer(); });
      showcaseFrame.addEventListener("mouseleave", () => { hovered = false; startTimer(); });
    }
    const showcaseFocusRoot = document.querySelector(".showcase-wrap") || showcaseFrame;
    if (showcaseFocusRoot) {
      showcaseFocusRoot.addEventListener("focusin", () => { focused = true; stopTimer(); });
      showcaseFocusRoot.addEventListener("focusout", (ev) => {
        if (ev && ev.relatedTarget && typeof showcaseFocusRoot.contains === "function" && showcaseFocusRoot.contains(ev.relatedTarget)) return;
        focused = false;
        startTimer();
      });
    }
    if (pauseBtn) pauseBtn.addEventListener("click", () => { paused = !paused; syncPauseBtn(); startTimer(); });
    applyMode(0);
    syncPauseBtn();
    startTimer();
  }

  // 3. Interactive Plugin Workbench tabs
  const wbTabs = [...document.querySelectorAll(".workbench-tabs [role='tab']")];
  const wbPanels = [...document.querySelectorAll(".workbench-panel[role='tabpanel']")];
  wireTabs(wbTabs, (idx) => {
    const target = wbTabs[idx].getAttribute("aria-controls");
    wbTabs.forEach((t, i) => { t.setAttribute("aria-selected", String(i === idx)); t.tabIndex = i === idx ? 0 : -1; });
    for (const p of wbPanels) p.hidden = p.id !== target;
  });

  // 3a. Dice check demo
  const rollBtn = document.querySelector("[data-wb-roll]");
  const dieNum = document.querySelector("[data-wb-die]");
  const dieTotal = document.querySelector("[data-wb-total]");
  const dieOutcome = document.querySelector("[data-wb-outcome]");
  const dieDetail = document.querySelector("[data-wb-detail]");
  if (rollBtn && dieNum && dieTotal && dieOutcome && dieDetail) {
    rollBtn.addEventListener("click", () => {
      const roll = 1 + Math.floor(Math.random() * 20);
      const total = roll + 4;
      const target = 16;
      const d = rollBtn.dataset;
      let label = d.fail || "Failure";
      let msg = d.msgFail || "";
      if (roll === 20) {
        label = d.critOk || "Critical success";
        msg = d.msgOk || "";
      } else if (total >= target) {
        label = d.ok || "Success";
        msg = d.msgOk || "";
      } else if (total >= target - 3) {
        label = d.partial || "Success with a cost";
        msg = d.msgPartial || "";
      }
      dieNum.textContent = String(roll);
      dieTotal.textContent = `= ${total}`;
      dieOutcome.textContent = label;
      dieDetail.textContent = `${roll} + 4 = ${total} / DC ${target} — ${msg}`;
      rollBtn.textContent = d.again || rollBtn.textContent;
    });
  }

  // 3b. Quests & secret unlock demo
  const questSteps = [...document.querySelectorAll(".wb-quest-step")];
  const secretBox = document.querySelector("[data-wb-secret]");
  if (questSteps.length > 0 && secretBox) {
    const syncQuests = () => {
      let done = 0;
      for (const b of questSteps) {
        const isDone = b.dataset.done === "true";
        if (isDone) done++;
        const st = b.querySelector(".status");
        if (st) st.textContent = isDone ? (b.dataset.labelDone || "Done") : (b.dataset.labelOpen || "Open");
      }
      secretBox.hidden = done < questSteps.length;
    };
    for (const b of questSteps) {
      b.addEventListener("click", () => {
        b.dataset.done = String(b.dataset.done !== "true");
        syncQuests();
      });
    }
    syncQuests();
  }

  // 3c. Relationship graph node focus
  const graphNodes = [...document.querySelectorAll(".wb-graph .node")];
  const graphEdges = [...document.querySelectorAll(".wb-graph line[data-sides]")];
  const graphNote = document.querySelector("[data-wb-graph-note]");
  if (graphNodes.length > 0) {
    const focusNode = (id) => {
      for (const n of graphNodes) {
        const active = n.dataset.id === id;
        n.dataset.active = String(active);
        if (active && graphNote && n.dataset.note) graphNote.textContent = n.dataset.note;
      }
      for (const e of graphEdges) {
        const sides = (e.dataset.sides || "").split(",");
        e.dataset.hot = String(sides.includes(id));
      }
    };
    for (const n of graphNodes) {
      n.addEventListener("click", () => focusNode(n.dataset.id));
      n.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); focusNode(n.dataset.id); }
      });
    }
    focusNode(graphNodes[0].dataset.id);
  }

  // 3d. Codex almanac filter
  const codexChips = [...document.querySelectorAll("[data-codex-filter]")];
  const codexCards = [...document.querySelectorAll(".wb-codex-card[data-cat]")];
  codexChips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const cat = chip.dataset.codexFilter;
      codexChips.forEach((c) => c.setAttribute("aria-pressed", String(c === chip)));
      for (const card of codexCards) {
        card.hidden = cat !== "all" && card.dataset.cat !== cat;
      }
    });
  });

  // 4. Desktop release catalog lookup (strict HTTPS + arch gating, safe DOM APIs)
  const dlNode = document.getElementById("downloads-data");
  const dlStatus = document.querySelector("[data-dl-status]");
  if (!dlNode) return;
  let cfg;
  try { cfg = JSON.parse(dlNode.textContent || "{}"); } catch { return; }

  const isHttpsUrl = (value) => {
    if (typeof value !== "string") return false;
    try { const u = new URL(value); return u.protocol === "https:" && Boolean(u.host); } catch { return false; }
  };
  const is01OrNewer = (tag) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(tag || "").trim());
    return Boolean(m && (Number(m[1]) > 0 || Number(m[2]) >= 1));
  };

  const specs = [
    { key: "mac-installer", re: /darwin.*\.dmg$|mac.*\.dmg$|arm64.*\.dmg$/i },
    { key: "mac-archive", re: /darwin.*\.zip$|mac.*\.zip$|arm64.*\.zip$/i },
    { key: "win-installer", re: /(?:setup|installer|win.*x64).*\.exe$/i, exclude: /portable/i },
    { key: "win-archive", re: /win.*\.zip$/i },
    { key: "win-portable", re: /portable.*\.exe$/i },
  ];

  const RELEASES_URL = "https://github.com/ackness/covel/releases";
  const ensureReleaseLink = (slot, primary) => {
    const existing = slot.querySelector("a[href]");
    if (existing && isHttpsUrl(existing.getAttribute("href"))) return;
    const link = document.createElement("a");
    link.className = "dl-action";
    link.href = RELEASES_URL;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    if (primary) link.dataset.primary = "true";
    link.textContent = cfg.notPublished || "View releases";
    slot.replaceChildren(link);
  };

  const applyFallback = (msg) => {
    if (dlStatus) dlStatus.textContent = msg;
    for (const el of document.querySelectorAll("[data-dl-slot]")) {
      const key = el.getAttribute("data-dl-slot");
      ensureReleaseLink(el, key === "mac-installer" || key === "win-installer");
    }
  };

  const loadReleases = async () => {
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch("https://api.github.com/repos/ackness/covel/releases?per_page=10", {
        headers: { Accept: "application/vnd.github+json" },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const releases = await res.json();
      if (!Array.isArray(releases)) throw new Error("Invalid");
      const valid = releases.filter((r) => r && !r.draft && Array.isArray(r.assets));
      const release = valid.find((r) => is01OrNewer(r.tag_name) && r.assets.length > 0);
      if (!release) {
        applyFallback(cfg.pre01Notice || cfg.fallbackStatus || "");
        return;
      }
      const safeAssets = release.assets.filter((a) => a && typeof a.name === "string" && isHttpsUrl(a.browser_download_url));
      if (dlStatus) {
        const tag = release.tag_name ? String(release.tag_name) : "";
        const date = typeof release.published_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(release.published_at) ? release.published_at.slice(0, 10) : "";
        dlStatus.textContent = [cfg.latestPrefix, tag, date].filter(Boolean).join(" · ");
      }
      for (const spec of specs) {
        const slot = document.querySelector(`[data-dl-slot="${spec.key}"]`);
        if (!slot) continue;
        const primary = spec.key === "mac-installer" || spec.key === "win-installer";
        const hit = safeAssets.find((a) => spec.re.test(a.name) && (!spec.exclude || !spec.exclude.test(a.name)));
        if (hit) {
          const link = document.createElement("a");
          link.className = "dl-action";
          link.href = hit.browser_download_url;
          link.rel = "noopener noreferrer";
          if (primary) link.dataset.primary = "true";
          link.textContent = cfg.downloadAction || "Download";
          slot.replaceChildren(link);
        } else {
          ensureReleaseLink(slot, primary);
        }
      }
    } catch {
      applyFallback(cfg.errorStatus || "");
    } finally {
      window.clearTimeout(timer);
    }
  };

  void loadReleases();
})();
