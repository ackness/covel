(() => {
  const root = document.documentElement;
  const LANG_KEY = "covel-site-lang";

  // Respect explicit ?lang= and saved choice; on the root English page only, honor zh browser preference on first visit.
  const currentLocale = root.dataset.locale || "en";
  const altHref = root.dataset.altHref || "";
  const params = new URLSearchParams(window.location.search);
  const queryLang = params.get("lang");
  if (queryLang === "en" || queryLang === "zh") {
    try { localStorage.setItem(LANG_KEY, queryLang); } catch {}
    if (queryLang !== currentLocale && altHref) {
      window.location.replace(altHref + window.location.hash);
      return;
    }
  } else if (currentLocale === "en" && altHref) {
    let saved = null;
    try { saved = localStorage.getItem(LANG_KEY); } catch {}
    const langs = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ""];
    const prefersZh = langs.some((tag) => String(tag).toLowerCase().startsWith("zh"));
    if (saved === "zh" || (!saved && prefersZh)) {
      window.location.replace(altHref + window.location.hash);
      return;
    }
  }

  for (const link of document.querySelectorAll("[data-set-lang]")) {
    link.addEventListener("click", () => {
      const target = link.getAttribute("data-set-lang");
      if (target === "en" || target === "zh") {
        try { localStorage.setItem(LANG_KEY, target); } catch {}
      }
    });
  }

  // Reusable arrow-key navigation for tablists.
  function wireTablist(tablist, onSelect) {
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    if (tabs.length === 0) return;
    const activate = (tab, moveFocus) => {
      for (const t of tabs) t.setAttribute("aria-selected", String(t === tab));
      if (moveFocus) tab.focus();
      onSelect(tab);
    };
    for (const tab of tabs) {
      tab.addEventListener("click", () => activate(tab, false));
      tab.addEventListener("keydown", (ev) => {
        const idx = tabs.indexOf(tab);
        if (idx < 0) return;
        let next = -1;
        if (ev.key === "ArrowRight") next = (idx + 1) % tabs.length;
        else if (ev.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
        else if (ev.key === "Home") next = 0;
        else if (ev.key === "End") next = tabs.length - 1;
        if (next >= 0) {
          ev.preventDefault();
          activate(tabs[next], true);
        }
      });
    }
  }

  // Hero interactive screenshot switcher + optional GIF toggle.
  const shotImg = document.getElementById("showcase-img");
  const shotCaption = document.getElementById("showcase-caption");
  const demoToggle = document.querySelector(".demo-toggle");
  let activeShot = null;

  const setDemoMode = (playing) => {
    if (!demoToggle || !shotImg) return;
    demoToggle.setAttribute("aria-pressed", String(playing));
    const labelSpan = demoToggle.querySelector("span");
    if (labelSpan) {
      labelSpan.textContent = playing
        ? demoToggle.dataset.hideLabel || "Back to stills"
        : demoToggle.dataset.showLabel || "Watch animated tour";
    }
    if (playing) {
      shotImg.src = demoToggle.dataset.gifSrc || shotImg.src;
      shotImg.alt = demoToggle.dataset.gifAlt || shotImg.alt;
      if (shotCaption) shotCaption.textContent = demoToggle.dataset.gifAlt || "";
    } else if (activeShot) {
      shotImg.src = activeShot.src;
      shotImg.alt = activeShot.alt;
      if (shotCaption) shotCaption.textContent = activeShot.caption;
    }
  };

  const showcaseTablist = document.querySelector(".showcase .seg-control");
  if (showcaseTablist && shotImg) {
    const first = showcaseTablist.querySelector('[role="tab"]');
    if (first) {
      activeShot = {
        src: first.dataset.shotSrc || shotImg.src,
        alt: first.dataset.shotAlt || shotImg.alt,
        caption: first.dataset.shotCaption || "",
      };
    }
    wireTablist(showcaseTablist, (tab) => {
      activeShot = {
        src: tab.dataset.shotSrc || shotImg.src,
        alt: tab.dataset.shotAlt || shotImg.alt,
        caption: tab.dataset.shotCaption || "",
      };
      if (demoToggle?.getAttribute("aria-pressed") === "true") setDemoMode(false);
      else {
        shotImg.src = activeShot.src;
        shotImg.alt = activeShot.alt;
        if (shotCaption) shotCaption.textContent = activeShot.caption;
      }
    });
  }

  if (demoToggle) {
    demoToggle.addEventListener("click", () => {
      const playing = demoToggle.getAttribute("aria-pressed") === "true";
      setDemoMode(!playing);
    });
  }

  // Quickstart tabs + copy buttons.
  const qsTablist = document.querySelector(".qs-card .seg-control");
  if (qsTablist) {
    wireTablist(qsTablist, (tab) => {
      const id = tab.dataset.qsTab;
      for (const panel of document.querySelectorAll(".qs-panel")) {
        panel.hidden = panel.id !== `panel-qs-${id}`;
      }
    });
  }

  for (const btn of document.querySelectorAll(".copy-btn")) {
    btn.addEventListener("click", async () => {
      const text = btn.dataset.copyText || "";
      const span = btn.querySelector("span");
      const copyLabel = btn.dataset.copyLabel || "Copy";
      const copiedLabel = btn.dataset.copiedLabel || "Copied";
      try {
        await navigator.clipboard.writeText(text);
        if (span) span.textContent = copiedLabel;
        window.setTimeout(() => { if (span) span.textContent = copyLabel; }, 1600);
      } catch {}
    });
  }

  // Desktop Releases loader with OS detection, 0.1-aware version matching, and honest error/retry states.
  const dlCard = document.getElementById("desktop-download");
  const dlBody = document.getElementById("desktop-download-body");
  if (!dlCard || !dlBody) return;

  let cfg;
  try { cfg = JSON.parse(dlCard.dataset.dlConfig || "{}"); } catch { return; }

  // Only return a platform when OS and CPU architecture compatibility with our builds (macOS arm64, Windows x64) are confirmed.
  const detectCompatiblePlatform = async () => {
    const uaData = navigator.userAgentData;
    const ua = navigator.userAgent || "";
    if (uaData?.mobile || /iPhone|iPad|iPod|Android/i.test(ua)) return null;
    let plat = uaData?.platform || "";
    let arch = "";
    let bitness = "";
    if (typeof uaData?.getHighEntropyValues === "function") {
      try {
        const hi = await uaData.getHighEntropyValues(["architecture", "bitness", "platform"]);
        if (hi.platform) plat = hi.platform;
        if (hi.architecture) arch = String(hi.architecture).toLowerCase();
        if (hi.bitness) bitness = String(hi.bitness);
      } catch {}
    }
    if (/mac/i.test(plat) || /Macintosh|Mac OS X/i.test(ua)) {
      return arch === "arm" ? "mac" : null;
    }
    if (/win/i.test(plat) || /Windows/i.test(ua)) {
      if (arch) return arch === "x86" && (!bitness || bitness === "64") ? "windows" : null;
      return /\b(?:WOW64|Win64|x64|x86_64|AMD64)\b/i.test(ua) ? "windows" : null;
    }
    return null;
  };

  const isHttpsUrl = (raw) => {
    try { return new URL(raw).protocol === "https:"; } catch { return false; }
  };

  const is01OrNewer = (tag) => /^v?(?:0\.[1-9]\d*|[1-9]\d*\.\d+)\.\d+/.test(String(tag || ""));

  const extractAssets = (release) => {
    const list = Array.isArray(release?.assets) ? release.assets : [];
    const safe = list.filter((a) => a && typeof a.name === "string" && typeof a.browser_download_url === "string" && isHttpsUrl(a.browser_download_url));
    const specs = [
      { platform: "mac", kind: "installer", label: cfg.macLabel, kindText: cfg.kindInstaller, re: /-mac-arm64\.dmg$/ },
      { platform: "mac", kind: "archive", label: cfg.macLabel, kindText: cfg.kindArchive, re: /-mac-arm64\.zip$/ },
      { platform: "windows", kind: "installer", label: cfg.winLabel, kindText: cfg.kindInstaller, re: /-win-x64\.exe$/ },
      { platform: "windows", kind: "portable", label: cfg.winLabel, kindText: cfg.kindPortable, re: /-win-x64-portable\.exe$/ },
      { platform: "windows", kind: "archive", label: cfg.winLabel, kindText: cfg.kindArchive, re: /-win-x64\.zip$/ },
    ];
    return specs
      .map((spec) => {
        const hit = safe.find((a) => spec.re.test(a.name));
        return hit ? { ...spec, name: hit.name, url: hit.browser_download_url } : null;
      })
      .filter(Boolean);
  };

  const makeEl = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  };

  const renderFallback = (message, isError) => {
    dlBody.replaceChildren();
    const note = makeEl("p", isError ? "dl-notice is-error" : "dl-notice", message);
    const actions = makeEl("div", "dl-actions");
    const link = makeEl("a", "btn-primary", cfg.openReleases);
    link.href = cfg.releasesUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    actions.appendChild(link);
    if (isError) {
      const retryBtn = makeEl("button", "btn-secondary", cfg.retry);
      retryBtn.type = "button";
      retryBtn.addEventListener("click", () => { void loadReleases(); });
      actions.appendChild(retryBtn);
    }
    dlBody.append(note, actions);
  };

  const renderLoading = () => {
    dlBody.replaceChildren();
    const wrap = makeEl("div", "dl-loading");
    wrap.setAttribute("role", "status");
    wrap.setAttribute("aria-busy", "true");
    wrap.append(
      makeEl("span", "sr-only forced-visible", cfg.loadingText),
      makeEl("div", "skel skel-btn"),
      makeEl("div", "skel skel-row"),
      makeEl("div", "skel skel-row"),
    );
    dlBody.appendChild(wrap);
  };

  const renderReady = (release, files, detected) => {
    dlBody.replaceChildren();
    const primary = detected ? files.find((f) => f.platform === detected && f.kind === "installer") : null;
    const releaseHref = isHttpsUrl(release.html_url) ? release.html_url : cfg.releasesUrl;

    const meta = makeEl("div", "dl-release-meta");
    if (release.tag_name) meta.appendChild(makeEl("span", "badge-tint num", String(release.tag_name)));
    if (release.prerelease) meta.appendChild(makeEl("span", "meta-chip", cfg.prereleaseTag));
    if (typeof release.published_at === "string" && /^\d{4}-\d{2}-\d{2}/.test(release.published_at)) {
      meta.appendChild(makeEl("span", "num", release.published_at.slice(0, 10)));
    }
    dlBody.appendChild(meta);

    const row = makeEl("div", "dl-primary-row");
    if (primary) {
      const btn = makeEl("a", "btn-primary", `${cfg.downloadAction} · ${primary.label}`);
      btn.href = primary.url;
      btn.rel = "noopener noreferrer";
      row.appendChild(btn);
      const allLink = makeEl("a", "inline-link", cfg.openReleases);
      allLink.href = releaseHref;
      allLink.target = "_blank";
      allLink.rel = "noopener noreferrer";
      row.appendChild(allLink);
    } else {
      const allBtn = makeEl("a", "btn-secondary", cfg.openReleases);
      allBtn.href = releaseHref;
      allBtn.target = "_blank";
      allBtn.rel = "noopener noreferrer";
      row.appendChild(allBtn);
    }
    dlBody.appendChild(row);

    const table = makeEl("table", "dl-table");
    const tbody = document.createElement("tbody");
    for (const file of files) {
      const tr = document.createElement("tr");
      const tdPlat = makeEl("td", "", `${file.label} · ${file.kindText}`);
      const tdLink = document.createElement("td");
      const a = makeEl("a", "dl-file-name", file.name);
      a.href = file.url;
      a.rel = "noopener noreferrer";
      tdLink.appendChild(a);
      tr.append(tdPlat, tdLink);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    dlBody.appendChild(table);
  };

  async function loadReleases() {
    renderLoading();
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch("https://api.github.com/repos/ackness/covel/releases?per_page=10", {
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const releases = await res.json();
      if (!Array.isArray(releases)) throw new Error("Invalid payload");
      const valid = releases.filter((r) => r && !r.draft);
      const modern = valid.find((r) => is01OrNewer(r.tag_name) && extractAssets(r).length > 0);
      if (modern) {
        const detected = await detectCompatiblePlatform();
        renderReady(modern, extractAssets(modern), detected);
        return;
      }
      const hasLegacy = valid.some((r) => extractAssets(r).length > 0);
      renderFallback(hasLegacy ? cfg.pre01Notice : cfg.fallbackStatus, false);
    } catch {
      renderFallback(cfg.errorStatus, true);
    } finally {
      window.clearTimeout(timer);
    }
  }

  void loadReleases();
})();
