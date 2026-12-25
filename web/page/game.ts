import type { Failure, Json, Result } from "#kernel";
import type { ScreenEvent, ShownStep, Start } from "../messages.ts";
import { isLiveOnServer, persistLiveSave, restoreBrowserSave, saveIssueKey, subscribeBrowserSaves, type SaveIssue } from "./browser-saves.ts";
import { castFromScene } from "./dialogue.ts";
import { el, ICONS, svgIcon } from "./dom.ts";
import { readReadingPrefs } from "./reading.ts";
import { openGameSettings } from "./settings/game.ts";
import { createSide } from "./side.ts";
import { createSoundPlayer } from "./sound.ts";
import { createStage } from "./stage.ts";
import { activeMode, address, applyTheme, askRemoval, frame, hasPublicModelFlag, isRemovingGame, json, open, post, resolvedTheme, state, statusOf, syncPublicModelFlag, t, type DraftSource, type OpenHandoff, type PendingEdit } from "./start.ts";
import { createStory, drawBlock } from "./story.ts";

/** `encoded` is the id as it stands in an address: the browser encodes it there. */
export async function openGame(encoded: string, draft: DraftSource, turn: number, handoff?: OpenHandoff): Promise<void> {
  state.lookingAt = undefined;
  let decodedId = encoded, initRestoreError: string | undefined;
  try { decodedId = decodeURIComponent(encoded); } catch {}
  if (state.info.publicMode && !isLiveOnServer(decodedId)) {
    const restored = await restoreBrowserSave(decodedId);
    if (turn !== state.opening) return;
    if (restored.ok) return (history.replaceState(null, "", `#/${encodeURIComponent(restored.id)}`), void open(draft, handoff));
    if (restored.code !== "not_found") initRestoreError = restored.code;
  }
  const game = state.info.games.find((game) => encodeURIComponent(game.id) === encoded);
  const world = state.info.worlds.find((world) => world.id === game?.world);
  await applyTheme(world);
  if (turn !== state.opening) return;
  const resolvedDraft = typeof draft === "function" ? draft() : draft;
  const path = `/games/${encoded}`;
  const left = new AbortController();
  const notice = el("div", { className: "notice", role: "alert" });
  const saveNotice = el("div", { className: "notice", role: "status", hidden: true });
  const focus = el("div", { className: "focus" });
  const input = el("textarea", {
    value: resolvedDraft,
    rows: 1,
    placeholder: t("say"),
    ariaLabel: t("say"),
    onkeydown: (event: KeyboardEvent) => {
      if (event.key === "Escape" && editing) return (event.preventDefault(), edit(undefined, true));
      // While an input method is open, Enter picks a word.
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      composer.requestSubmit();
    },
  });
  const send = el("button", { className: "primary", textContent: t("send") });
  const stopRequest = () => void post(`${path}/stop`, null);
  let isSpectator = false;
  let autoLeft = 0;
  let autoGen = 0;
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let afterAuto: (() => void) | undefined;
  const stopAuto = (abort = false) => {
    autoGen += 1;
    autoLeft = 0;
    afterAuto = undefined;
    if (autoTimer) (clearTimeout(autoTimer), (autoTimer = undefined));
    if (abort && busy()) stopRequest();
    update();
  };
  const stop = el("button", { className: "stop", hidden: true, textContent: t("stop"), onclick: () => stopAuto(true) });
  const autoLimit = el("input", { type: "number", min: "1", max: "20", value: "3", ariaLabel: t("auto_limit") });
  const autoOne = el("button", { type: "button", textContent: t("continue"), onclick: () => void call("main@1/respond", { text: t("auto_prompt") }) });
  const autoGo = el("button", { type: "button", className: "primary", textContent: t("auto_start"), onclick: () => startAuto() });
  const autoStatus = el("span", { className: "auto-status", hidden: true });
  const autoStopBtn = el("button", { type: "button", hidden: true, textContent: t("stop"), onclick: () => stopAuto(true) });
  const autoBar = el("div", { className: "auto-bar", hidden: true }, autoOne, autoLimit, autoGo, autoStatus, autoStopBtn);
  const editBanner = el(
    "div",
    { className: "editing", hidden: true },
    el("span", { textContent: t("editing") }),
    el("button", { textContent: t("cancel"), onclick: () => edit(undefined, true) }),
  );
  const composer = el(
    "form",
    {
      onsubmit: (event: SubmitEvent) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        stopAuto(false);
        if (editing) void rewrite(editing.parent, text);
        else void call("main@1/respond", { text });
      },
    },
    input,
    send,
  );
  const details = el("dialog", { onclick: (event) => { if (event.target === details) details.close(); }, onclose: () => details.classList.remove("side-drawer") });

  /** The newest step this page has seen, and whether there is one to take back. */
  let seen = 0, savedMark = "", savingMark = "", latestMark = "", saveAttempts = 0, restoring = false, idlePaused = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined, pendingRemap: string | undefined, screenHead: ShownStep | undefined;
  let pendingError = handoff?.error, pendingRewrite = handoff?.rewrite, pendingEdit = handoff?.edit;
  let needsModelConfirm = Boolean(state.info.publicMode && !state.info.hasModel && (handoff?.modelLost || state.modelLost));
  state.modelLost = false;
  let undoable = false;
  let turnCount = 0;
  let editing: { seq: number; parent: number; said?: string; request?: string } | undefined;
  let afterViews: (() => void) | undefined;
  /** This page waits for the answer to its own request. */
  let sending = false;
  /** The game has not said yet that it is the player's turn; another page may have made it work. */
  let working = true;
  const busy = () => sending || working;
  /** The last call. Until it is known to have arrived, perhaps only its answer got lost, so trying again must use the same request id. */
  let last: { what: string; request: string; text?: string; arrived: boolean } | undefined;
  /** Last seen bar fractions, so a rise or fall can be highlighted briefly on the next update. */
  let shares: Map<string, number> | undefined;
  let lastCallError: Failure | undefined;
  /** True only between a live `step` event and its trailing `views` (not on screen/reload/undo). */
  let liveStepPending = false;
  let turnPreview = "";

  /** What to say is only proposed: it goes into the box, where it can still be changed. */
  function choose({ call: name, input: value }: { call: string; input: Json }): void {
    if (name !== "main@1/respond") return void call(name, value);
    input.value = (value as { text: string }).text;
    input.focus();
  }

  const gameId = game?.id ?? decodeURIComponent(encoded);
  const storyView = createStory({
    gameId,
    signal: left.signal,
    isBusy: busy,
    editingSeq: () => editing?.seq,
    onEdit: (step) => edit(step),
    onChoose: choose,
    onSwitchVersion: (target) => {
      stopAuto(false);
      void call("kernel@1/goto", { step: target });
    },
    onStepArrived: (step) => {
      if (last && !last.arrived && step.request === last.request) {
        last.arrived = true;
        if (!sending && input.value === last.text) input.value = "";
      }
    },
  });
  const side = createSide({ world, encoded, onChoose: choose, signal: left.signal });
  const stageView = createStage({ world, signal: left.signal });
  const sound = createSoundPlayer(left.signal);
  let hasScene = false;
  const readBtn = el("button", { type: "button", ariaPressed: "true", textContent: t("view_read"), onclick: () => setViewMode("read", true) });
  const stageBtn = el("button", { type: "button", ariaPressed: "false", textContent: t("view_stage"), onclick: () => setViewMode("stage", true) });
  const viewToggle = el("div", { className: "view-toggle", role: "group", hidden: true }, readBtn, stageBtn);
  const main = el("main", { className: "game" }, el("section", { className: "reading" }, storyView.wrap, stageView.root, notice, saveNotice, focus, editBanner, autoBar, stop, composer), side.panel, details, side.drawer, stageView.historyDialog);
  side.bindMain(main);

  function setViewMode(mode: "read" | "stage", savePref = false): void {
    const inStage = mode === "stage" && hasScene;
    if (savePref) localStorage.setItem("viewMode", mode);
    main.classList.toggle("in-stage", inStage);
    storyView.wrap.hidden = inStage;
    stageView.setActive(inStage);
    readBtn.ariaPressed = String(!inStage);
    stageBtn.ariaPressed = String(inStage);
  }
  addEventListener("covel:settings", () => {
    side.syncPanel();
    setViewMode(localStorage.getItem("viewMode") === "stage" ? "stage" : "read", false);
  }, { signal: left.signal });

  const turnBadge = el("span", { className: "turn-badge" });
  const updateTurn = (steps?: ShownStep[]) => {
    if (steps) turnCount = steps.filter((s) => s.said || s.shows.some((x) => x.story)).length;
    turnBadge.textContent = turnCount > 0 ? t("turn").replace("{count}", String(turnCount)) : "";
  };
  const adjust = el("button", { type: "button", className: "icon-btn", ariaLabel: t("adjust"), title: t("adjust"), ariaHasPopup: "dialog" }, svgIcon(ICONS.settings));
  const undo = el("button", { type: "button", textContent: t("undo"), onclick: () => { moreMenu.open = false; stopAuto(false); void call("kernel@1/undo", null); } });
  const mobilePlugins = el("button", { type: "button", className: "menu-mobile-only", textContent: t("plugins"), onclick: () => { moreMenu.open = false; adjust.click(); } });
  const mobileMode = el("button", { type: "button", className: "menu-mobile-only", onclick: () => { moreMenu.open = false; shellControls.toggleMode(); syncMobileMode(); } });
  const mobileSettings = el("button", { type: "button", className: "menu-mobile-only", textContent: t("settings"), onclick: () => { moreMenu.open = false; shellControls.openSettings(); } });
  const moreMenu = el(
    "details",
    { className: "menu" },
    el("summary", { ariaLabel: t("more"), title: t("more") }, svgIcon(ICONS.more)),
    el(
      "div",
      { className: "menu-list" },
      undo,
      el("a", { href: `/games/${encoded}/save`, download: `${gameId}.json`, textContent: t("download"), onclick: () => { moreMenu.open = false; } }),
      el("button", { type: "button", className: "problem", textContent: t("delete"), onclick: () => { moreMenu.open = false; askRemoval(gameId); } }),
      mobilePlugins,
      mobileMode,
      mobileSettings,
    ),
  );
  const syncMobileMode = () => {
    const meta = resolvedTheme(world).meta;
    mobileMode.hidden = (meta?.modes.length ?? 1) <= 1;
    mobileMode.textContent = activeMode(meta) === "dark" ? t("light_mode") : t("dark_mode");
  };
  syncMobileMode();
  const needsChoice = () => !focus.classList.contains("ideas") && focus.childElementCount > 0;

  function startAuto(): void {
    if (!isSpectator || needsChoice() || busy()) return;
    const n = Math.min(20, Math.max(1, Math.trunc(Number(autoLimit.value) || 3)));
    autoLimit.value = String(n);
    autoGen += 1;
    autoLeft = n;
    void stepAuto(autoGen, seen);
  }

  async function stepAuto(gen: number, expectedSeen: number): Promise<void> {
    if (gen !== autoGen || autoLeft <= 0 || !isSpectator || left.signal.aborted || needsChoice() || busy()) return;
    if (seen !== expectedSeen) return stopAuto(false);
    const before = seen;
    if (!(await call("main@1/respond", { text: t("auto_prompt") }, undefined, expectedSeen))) return;
    if (gen !== autoGen) return;
    if (autoLeft > 0) autoLeft -= 1;
    update();
    const schedule = () => {
      if (gen !== autoGen || autoLeft <= 0 || autoTimer !== undefined || !isSpectator || left.signal.aborted || needsChoice() || notice.childNodes.length || busy()) return;
      const nextExpected = seen;
      autoTimer = setTimeout(() => {
        autoTimer = undefined;
        void stepAuto(gen, nextExpected);
      }, 220);
      update();
    };
    if (seen !== before) schedule();
    else afterAuto = schedule;
  }

  function edit(step?: ShownStep, clear = false): void {
    stopAuto(false);
    editing = step && step.parent !== null ? { seq: step.seq, parent: step.parent, said: step.said, request: step.request } : undefined;
    storyView.markEditing(editing?.seq);
    editBanner.hidden = !editing;
    composer.hidden = needsChoice() && !editing;
    if (editing && step?.said) {
      input.value = step.said;
      input.focus();
      input.setSelectionRange(step.said.length, step.said.length);
    } else if (clear) input.value = "";
    update();
  }
  const currentEdit = (fallbackText?: string): PendingEdit | undefined =>
    editing ? { ...editing, text: input.value || fallbackText || "" } : undefined;
  const preserveHandoff = (extra?: OpenHandoff, fallbackText?: string): OpenHandoff | undefined => {
    const modelLost = extra?.modelLost ?? (needsModelConfirm || undefined);
    const editState = extra?.edit ?? currentEdit(fallbackText);
    const out: OpenHandoff = { ...extra, ...(modelLost ? { modelLost } : {}), ...(editState ? { edit: editState } : {}) };
    return Object.keys(out).length > 0 ? out : undefined;
  };

  function update(): void {
    const runningAuto = autoLeft > 0 || autoTimer !== undefined;
    const hasError = notice.childNodes.length > 0 && !notice.dataset.kind;
    main.ariaBusy = String(busy());
    document.documentElement.dataset.state = busy() ? "working" : hasError ? "failed" : composer.hidden ? "choice" : "idle";
    for (const button of main.querySelectorAll<HTMLButtonElement>(".choices button, .said-edit, .reply-versions button, .version-compare button"))
      button.disabled = busy() || button.dataset.edge === "1";
    send.hidden = busy();
    const showAuto = isSpectator && !needsChoice();
    stop.hidden = !busy() || showAuto;
    autoBar.hidden = !showAuto;
    autoOne.disabled = busy() || runningAuto;
    autoLimit.disabled = busy() || runningAuto;
    autoGo.hidden = runningAuto;
    autoGo.disabled = busy();
    autoStatus.hidden = !runningAuto;
    autoStatus.textContent = t("auto_progress").replace("{count}", String(autoLeft));
    autoStopBtn.hidden = !runningAuto && !busy();
    adjust.disabled = busy() || !adjust.onclick;
    undo.disabled = busy() || !undoable;
    storyView.syncBusy(busy());
  }

  async function call(name: string, value: Json, retry?: () => void, at = seen, rewriteText?: string) {
    if (busy()) return false;
    const what = JSON.stringify([name, value]);
    const text = name === "main@1/respond" ? (value as { text: string }).text : undefined;
    if (!last || last.arrived || last.what !== what) last = { what, request: `${Date.now()}-${Math.random()}`, text, arrived: false };
    const mine = last;
    storyView.clearAnchor();
    if (text) {
      if (input.value.trim() === text) input.value = ""; // When trying again they may be writing the next one already.
      storyView.showSaid(text);
    }
    clearNotice();
    lastCallError = undefined;
    sending = true;
    update();
    const hadModel = Boolean(state.info.publicMode && (state.info.hasModel || hasPublicModelFlag()));
    const result = await post<Result>(`${path}/call`, { name, input: value, request: mine.request, seen: at });
    if (left.signal.aborted) return false;
    if (!result.ok && state.info.publicMode && result.error.code === "not_found" && statusOf(result) === 404) {
      const targetId = pendingRemap ?? (await restoreBrowserSave(gameId));
      const restored = typeof targetId === "string" ? { ok: true as const, id: targetId } : targetId;
      pendingRemap = undefined;
      if (left.signal.aborted) return false;
      if (restored.ok) {
        if (hadModel) {
          const fresh = await fetch(address("/start"), { signal: left.signal })
            .then((r) => (r.ok ? (r.json() as Promise<Start>) : undefined))
            .catch(() => undefined);
          if (left.signal.aborted) return false;
          if (!fresh?.hasModel) {
            if (fresh) syncPublicModelFlag(false);
            const editHandoff = currentEdit(rewriteText);
            goToRestored(restored.id, () => input.value || text || rewriteText || "", {
              ...(fresh ? { modelLost: true } : {}),
              ...(editHandoff ? { edit: editHandoff } : {}),
            });
            return false;
          }
        }
        const again = await post<Result>(`/games/${encodeURIComponent(restored.id)}/call`, { name, input: value, request: mine.request, seen: at });
        if (left.signal.aborted) return false;
        if (again.ok) { mine.arrived = true; needsModelConfirm = false; await persistLiveSave(restored.id, world?.id ?? game?.world ?? null, game?.title); }
        if (left.signal.aborted) return false;
        const readDraft = () => (again.ok ? (rewriteText && input.value.trim() === rewriteText ? "" : input.value) : (input.value || text || rewriteText || ""));
        const rewriteParent = name === "kernel@1/goto" && value && typeof value === "object" && "step" in value ? Number((value as { step: number }).step) : -1;
        const nextHandoff: OpenHandoff | undefined = again.ok ? (rewriteText ? { rewrite: { text: rewriteText, request: mine.request, parent: rewriteParent } } : undefined) : preserveHandoff({ error: again.error }, rewriteText);
        if (!again.ok) lastCallError = again.error;
        return (goToRestored(restored.id, readDraft, nextHandoff), again.ok && again);
      }
      if (restored.code !== "not_found") {
        sending = false;
        lastCallError = { code: restored.code, message: restored.code, retryable: restored.code === "unavailable" || restored.code === "rate_limited" || restored.code === "conflict" };
        reportRestoreError(restored.code, retry ?? (() => void call(name, value, undefined, at, rewriteText)));
        if (text || rewriteText) input.value ||= text ?? rewriteText!;
        return (update(), false);
      }
    }
    if (pendingRemap && !left.signal.aborted) { const nextId = pendingRemap; pendingRemap = undefined; return (goToRestored(nextId, () => input.value, preserveHandoff(undefined, rewriteText)), result.ok && result); }
    sending = false;
    if (result.ok) { mine.arrived = true; needsModelConfirm = false; }
    else if (!mine.arrived) {
      lastCallError = result.error;
      stopAuto(false);
      report(result.error, retry ?? (() => void call(name, value, undefined, at, rewriteText)));
      if (name === "kernel@1/change" && result.error.code === "unavailable") notice.append(result.error.message);
      if (text || rewriteText) input.value ||= text ?? rewriteText!;
    }
    update();
    return result.ok && result;
  }

  /** Rewinds to before an earlier utterance, waits for the new head `seen`, then sends the replacement. */
  async function rewrite(parent: number, text: string): Promise<void> {
    const before = seen;
    if (!(await call("kernel@1/goto", { step: parent }, () => void rewrite(parent, text), seen, text))) return;
    if (left.signal.aborted) return;
    edit();
    const sendNext = () => void call("main@1/respond", { text });
    if (seen !== before) sendNext();
    else afterViews = sendNext;
  }

  const clearNotice = () => { delete notice.dataset.kind; notice.replaceChildren(); };
  function showModelLostNotice(withContinue = false): void {
    notice.dataset.kind = "model_lost";
    notice.replaceChildren(
      el("span", { textContent: t("session_model_lost") }),
      (state.info.publicModels?.allowed.length ?? 0) > 0
        ? el("button", { type: "button", textContent: t("settings"), onclick: () => shellControls.openSettings(true) })
        : "",
      withContinue ? el("button", { type: "button", textContent: t("continue"), onclick: () => void open(() => input.value, preserveHandoff()) }) : "",
    );
  }
  function showIdleNotice(): void {
    notice.dataset.kind = "idle";
    notice.replaceChildren(
      el("span", { textContent: t("session_idle") }),
      el("button", { type: "button", textContent: t("continue"), onclick: () => void open(() => input.value, preserveHandoff()) }),
    );
  }
  function report(error: Failure, again: () => void): void {
    delete notice.dataset.kind;
    notice.replaceChildren(
      el("span", { textContent: t(error.code), title: error.message }),
      error.retryable && el("button", { textContent: t("retry"), onclick: again }) || "",
    );
  }
  const goToRestored = (nextId: string, nextDraft: DraftSource, nextHandoff?: OpenHandoff) => { history.replaceState(null, "", `#/${encodeURIComponent(nextId)}`); void open(nextDraft, nextHandoff); };
  const reportRestoreError = (code: string, again: () => void) => report({ code, message: code, retryable: code === "unavailable" || code === "rate_limited" || code === "conflict" }, again);
  const reportSaveIssue = (issue: SaveIssue) => { saveNotice.hidden = false; saveNotice.replaceChildren(el("span", { textContent: t(saveIssueKey(issue)) }), issue === "conflict" ? el("button", { textContent: t("retry"), onclick: () => void open(() => input.value) }) : ""); };
  const scheduleSave = (mark: string) => {
    if (!state.info.publicMode || left.signal.aborted || mark === savedMark || mark === savingMark) return;
    clearTimeout(saveTimer);
    savingMark = mark;
    void persistLiveSave(gameId, world?.id ?? game?.world ?? null, game?.title).then((r) => {
      if (savingMark === mark) savingMark = "";
      if (left.signal.aborted || mark !== latestMark) return;
      if (r.saved) { savedMark = mark; saveAttempts = 0; saveNotice.hidden = true; saveNotice.replaceChildren(); return; }
      if (r.issue) { saveAttempts = 0; return reportSaveIssue(r.issue); }
      const delay = [400, 1000, 2000][saveAttempts++];
      if (delay !== undefined) saveTimer = setTimeout(() => { if (!left.signal.aborted && latestMark === mark) scheduleSave(mark); }, delay);
      else { saveAttempts = 0; reportSaveIssue("unavailable"); }
    });
  };

  function receive(event: ScreenEvent): void {
    switch (event.type) {
      case "removed":
        if (state.info.publicMode && isRemovingGame(gameId)) return;
        state.leave();
        return void frame(world, {}, el("p", { className: "notice", role: "alert", textContent: t("removed") }));
      case "idle": {
        idlePaused = true;
        working = false;
        liveStepPending = false;
        storyView.clearPreview();
        stageView.clearPreview();
        stopAuto(false);
        const lostModel = Boolean(state.info.publicMode && (state.info.hasModel || needsModelConfirm));
        if (lostModel) {
          needsModelConfirm = true;
          state.info.hasModel = false;
          if (state.info.publicModels) state.info.publicModels = { ...state.info.publicModels, active: undefined };
          showModelLostNotice(true);
        } else showIdleNotice();
        break;
      }
      case "screen": {
        stopAuto(false);
        screenHead = event.steps.at(-1);
        details.close(); // What it shows may have been undone.
        side.closeDrawer();
        const matchesEdit = (target: { seq: number; parent: number; said?: string; request?: string }, step: ShownStep) =>
          step.seq === target.seq &&
          step.parent === target.parent &&
          (target.request === undefined || step.request === target.request) &&
          (target.said === undefined || step.said === target.said);
        if (pendingEdit) {
          const target = pendingEdit;
          pendingEdit = undefined;
          const match = event.steps.find((step) => matchesEdit(target, step));
          if (match) {
            editing = { seq: match.seq, parent: match.parent!, said: match.said, request: match.request };
            editBanner.hidden = false;
            input.value ||= target.text;
          } else {
            input.value ||= target.text;
            pendingError ??= { code: "conflict", message: "The edited message is no longer on the current route", retryable: false };
          }
        } else if (editing && !event.steps.some((step) => matchesEdit(editing!, step))) edit();
        clearNotice();
        working = true;
        liveStepPending = false;
        turnPreview = "";
        sound.resetScreen();
        storyView.showScreen(event.steps);
        stageView.setSteps(event.steps);
        updateTurn(event.steps);
        break;
      }
      case "step": {
        screenHead = event.step;
        if (details.querySelector(".adjust")) details.close();
        clearNotice();
        working = true; // Until the views come: the game may go on by itself.
        liveStepPending = true;
        turnPreview = "";
        const hasStory = storyView.appendStep(event.step);
        stageView.appendStep(event.step);
        for (const s of event.step.shows) if (s.block.type === "sound" && !s.block.loop) sound.playOnce(s.block.asset);
        if (event.step.said || hasStory) {
          turnCount += 1;
          updateTurn();
        }
        break;
      }
      case "preview":
        working = true;
        turnPreview += event.text;
        storyView.setPreview(turnPreview);
        stageView.setPreview(turnPreview);
        break;
      case "failed":
        working = false;
        liveStepPending = false;
        turnPreview = "";
        storyView.clearPreview();
        stageView.clearPreview();
        stopAuto(false);
        report(event.error, () => void open(input.value)); // Whoever opens a game sets it going again.
        break;
      case "views": {
        turnPreview = "";
        storyView.clearPreview();
        stageView.clearPreview();
        working = false;
        seen = event.seen;
        isSpectator = event.main === "official.narrator-spectator";
        const fromLiveStep = liveStepPending;
        liveStepPending = false;
        storyView.updateCast(castFromScene(event.scene));
        stageView.setScene(event.scene);
        sound.syncViews([...event.scene, ...event.panel, ...event.focus], fromLiveStep);
        hasScene = event.scene.some((v) => v.block.type === "card");
        viewToggle.hidden = !hasScene;
        if (!hasScene && stageView.isActive()) setViewMode("read");
        else if (hasScene && !stageView.isActive() && localStorage.getItem("viewMode") === "stage") setViewMode("stage");
        adjust.onclick = event.main ? () => openGameSettings({ details, view: event, world, gameId, call, lastError: () => lastCallError, onStop: stopRequest, onRetry: () => adjust.click(), onChoose: choose }) : null;
        undoable = event.undo;
        const nextShares = new Map<string, number>();
        side.render(event.status, event.panel, shares, nextShares);
        const focusBlocks = event.focus.filter((item) => item.block.type !== "sound");
        focus.replaceChildren(...[...focusBlocks, ...event.ideas].flatMap(({ plugin, block }) => drawBlock(block, { plugin, shares, nextShares, onChoose: choose }) ?? []));
        shares = nextShares;
        // Who has to choose cannot type; who only gets ideas can.
        focus.classList.toggle("ideas", focusBlocks.length === 0);
        composer.hidden = focusBlocks.length > 0 && !editing;
        if (!isSpectator || focusBlocks.length > 0) stopAuto(false);
        if (composer.hidden) {
          if (document.activeElement === document.body) focus.querySelector("button")?.focus(); // The one just used is gone.
        } else if (matchMedia("(hover: hover)").matches) input.focus();
        if (pendingError) { report(pendingError, () => void open(input.value)); pendingError = undefined; }
        else if (needsModelConfirm && state.info.publicMode && !state.info.hasModel) showModelLostNotice();
        const saveMark = `${event.seen}:${event.branches.map((b) => `${b.seq}@${b.time}`).join(",")}`;
        if (state.info.publicMode && saveMark !== latestMark) { latestMark = saveMark; saveAttempts = 0; scheduleSave(saveMark); }
        break;
      }
    }
    update();
    if (event.type === "views") {
      if (pendingRewrite) {
        const rw = pendingRewrite;
        pendingRewrite = undefined;
        if (screenHead && screenHead.request === rw.request && screenHead.parent === rw.parent && seen === screenHead.seq) {
          void call("main@1/respond", { text: rw.text });
        } else {
          input.value ||= rw.text;
          report({ code: "conflict", message: "The game moved to another step before the edit was sent", retryable: false }, () => void open(() => input.value));
          update();
        }
      } else {
        if (afterViews) {
          const next = afterViews;
          afterViews = undefined;
          next();
        }
        if (afterAuto) {
          const next = afterAuto;
          afterAuto = undefined;
          next();
        }
      }
    }
  }

  state.leave = () => {
    clearTimeout(saveTimer);
    stopAuto(false);
    left.abort();
    delete document.documentElement.dataset.state;
  };
  addEventListener("covel:models", () => {
    if (!state.info.hasModel) return;
    needsModelConfirm = false;
    state.modelLost = false;
    if (notice.dataset.kind !== "model_lost") return;
    if (idlePaused) showIdleNotice();
    else clearNotice();
    update();
  }, { signal: left.signal });
  addEventListener(
    "keydown",
    (event) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      if (!/^[1-9]$/.test(event.key) || busy() || document.querySelector("dialog[open]")) return;
      if (document.activeElement?.matches("input, textarea, select, [contenteditable]")) return;
      const button = focus.querySelectorAll<HTMLButtonElement>(".choices button")[Number(event.key) - 1];
      if (button && !button.disabled) (event.preventDefault(), button.click());
    },
    { signal: left.signal },
  );
  if (state.info.publicMode) subscribeBrowserSaves((msg) => {
    if (left.signal.aborted) return;
    if (msg.type === "deleted") {
      state.info.games = state.info.games.filter((g) => !msg.ids.includes(g.id));
      if (msg.ids.includes(gameId)) receive({ type: "removed" });
    } else if (msg.type === "remapped") {
      const entry = state.info.games.find((g) => g.id === msg.oldId);
      if (entry) entry.id = msg.newId;
      if (msg.oldId === gameId || msg.oldId === pendingRemap) { if (sending) pendingRemap = msg.newId; else goToRestored(msg.newId, () => input.value, preserveHandoff()); }
    } else if (msg.type === "renamed") {
      const entry = state.info.games.find((g) => g.id === msg.id);
      if (entry) { if (msg.title) entry.title = msg.title; else delete entry.title; }
    }
  }, left.signal);
  /** Like an EventSource, which can only GET, see the server. */
  async function listen(): Promise<void> {
    const response = await fetch(address(`${path}/events`), { ...json, body: "null", signal: left.signal });
    if (!response.ok) {
      const { error } = (await response.json()) as Extract<Result, { ok: false }>; // Fails for the page of a broken proxy, which is worth another try.
      if (response.status === 404 && error.code === "not_found") {
        if (state.info.publicMode && !restoring) {
          restoring = true;
          const restored = await restoreBrowserSave(gameId);
          restoring = false;
          if (left.signal.aborted) return;
          if (restored.ok) { if (sending) { pendingRemap = restored.id; return; } return goToRestored(restored.id, () => input.value, preserveHandoff()); }
          if (restored.code !== "not_found") return (working = false, reportRestoreError(restored.code, () => void open(() => input.value)), update());
        }
        return receive({ type: "removed" });
      }
      working = false;
      report(error, () => void open(() => input.value));
      return update();
    }
    let buffer = "";
    for (const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader(); ; ) {
      const { value, done } = await reader.read();
      if (done) break;
      const events = (buffer + value).split("\n\n");
      buffer = events.pop()!;
      for (const event of events) if (event.startsWith("data: ")) storyView.grow(() => receive(JSON.parse(event.slice("data: ".length))));
    }
    if (idlePaused) return;
    throw new Error("The connection ended");
  }
  const connect = (): void =>
    void listen().catch(() => {
      if (left.signal.aborted || idlePaused) return;
      delete notice.dataset.kind;
      notice.replaceChildren(t("offline"));
      update();
      setTimeout(() => left.signal.aborted || idlePaused || connect(), 2000);
    });
  if (initRestoreError) { working = false; reportRestoreError(initRestoreError, () => void open(draft)); }
  else connect();

  const topbar = el(
    "header",
    { className: "topbar" },
    el("a", { className: "back-link", href: "#" }, svgIcon(ICONS.back), el("span", { textContent: t("worlds") })),
    world?.cover && el("img", { className: "session-thumb", src: `/worlds/${world.cover}`, alt: "" }),
    el("h1", { textContent: world?.title ?? game?.id ?? "" }),
    turnBadge,
    el("div", { className: "topbar-actions" }, viewToggle, adjust, moreMenu, side.button),
  );
  const shellControls = frame(world, { inGame: true, gameId, topbar, onPlugins: () => adjust.click() }, main);
  update();
}
