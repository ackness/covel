import type { Json } from "#kernel";
import { CheckCircle2, ChevronDown, Pencil, RefreshCw, Save, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { postApi, statusOf, withLanguage, type Start, type WorldEditorState, type WorldInfo } from "@/api/client.ts";
import { ActionBar } from "@/components/ActionBar.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import type { SchemaFormHandle } from "@/components/schema-form-types.ts";
import { SegmentedControl } from "@/components/SegmentedControl.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible.tsx";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Label } from "@/components/ui/label.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

const DEFAULT_THEME = "__follow_world__";
const NO_COMBAT = "__no_combat__";

type CheckRes = { ok: boolean; problems: string[] };
type SaveRes = { ok: true; id: string; worlds: Start["worlds"]; reloadFailed?: boolean; reloadError?: string };
type EditorBanner = { tone: "success" | "destructive"; items: string[]; conflict?: boolean };
type RevealTarget = { tab: "basics" | "plugins"; pluginId?: string; focusId?: string };

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  }
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const ka = Object.keys(oa);
  const kb = Object.keys(ob);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(ob, k) && sameJson(oa[k], ob[k]));
}

function PluginSchemaCard({
  pluginId,
  title,
  schema,
  values,
  labels,
  defaultOpen,
  revealCount,
  disabled,
  onChange,
  registerRef,
}: {
  pluginId: string;
  title: string;
  schema: WorldEditorState["schemas"][string];
  values: Record<string, Json>;
  labels?: Record<string, string>;
  defaultOpen: boolean;
  revealCount: number;
  disabled: boolean;
  onChange: (next: Record<string, Json>) => void;
  registerRef: (id: string, handle: SchemaFormHandle | null) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const localRef = useRef<SchemaFormHandle | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (revealCount <= 0) return;
    setOpen(true);
    requestAnimationFrame(() => {
      cardRef.current?.scrollIntoView({ block: "nearest" });
    });
  }, [revealCount]);

  const formRefAdapter = useMemo(
    () => ({
      get current() {
        return localRef.current;
      },
      set current(handle: SchemaFormHandle | null) {
        localRef.current = handle;
        registerRef(pluginId, handle);
      },
    }),
    [pluginId, registerRef],
  );

  useEffect(() => () => registerRef(pluginId, null), [pluginId, registerRef]);

  return (
    <Collapsible
      ref={cardRef}
      open={open}
      onOpenChange={setOpen}
      data-plugin={pluginId}
      className="rounded-md border border-border bg-card"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-start text-sm font-medium text-foreground transition-colors hover:bg-accent/50"
        >
          <span className="truncate">{title}</span>
          <ChevronDown
            className={cn(
              "size-4 shrink-0 text-muted-foreground transition-transform duration-[var(--dur-fast)] ease-[var(--ease-out)]",
              open && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent forceMount className={cn(!open && "hidden")}>
        <div className="border-t border-border px-3.5 py-3">
          <SchemaForm
            schema={schema}
            values={values}
            labels={labels}
            disabled={disabled}
            onChange={onChange}
            formRef={formRefAdapter}
          />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export default function WorldEditorDialog({
  open,
  world,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  world: WorldInfo;
  onOpenChange: (open: boolean) => void;
  onSaved: (id: string) => Promise<void>;
}) {
  const { info, language, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const [editorState, setEditorState] = useState<WorldEditorState | null>(null);
  const [loadKey, setLoadKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [tab, setTab] = useState<"basics" | "plugins">("basics");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [themeId, setThemeId] = useState<string>(DEFAULT_THEME);
  const [chosenMain, setChosenMain] = useState<string>("official.narrator");
  const [chosenPlugins, setChosenPlugins] = useState<Set<string>>(() => new Set());
  const [banner, setBanner] = useState<EditorBanner | null>(null);
  const [busyAction, setBusyAction] = useState<"check" | "save" | null>(null);
  const [revealCounts, setRevealCounts] = useState<Record<string, number>>({});
  const [pendingFocus, setPendingFocus] = useState<{ id: string; seq: number } | null>(null);
  const [, setFormTick] = useState(0);

  const cachedRef = useRef<Record<string, Record<string, Json>>>({});
  const formRefs = useRef<Map<string, SchemaFormHandle>>(new Map());
  const loadAbortRef = useRef<AbortController | null>(null);
  const reqAbortRef = useRef<AbortController | null>(null);
  const statusRef = useRef<HTMLDivElement | null>(null);
  const lastFocusSeqRef = useRef(0);
  const busyRef = useRef<"check" | "save" | null>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const languageRef = useRef(language);
  languageRef.current = language;
  busyRef.current = busyAction;

  const registerRef = useCallback((id: string, handle: SchemaFormHandle | null) => {
    if (handle) formRefs.current.set(id, handle);
    else formRefs.current.delete(id);
  }, []);

  const snapshotForms = useCallback(() => {
    for (const [id, handle] of formRefs.current) {
      const read = handle.read();
      if (read.ok) cachedRef.current[id] = read.value;
    }
  }, []);

  const loadEditor = useCallback(async (lang: string) => {
    loadAbortRef.current?.abort();
    const ac = new AbortController();
    loadAbortRef.current = ac;
    setLoading(true);
    setLoadError(null);
    setBanner(null);

    try {
      const res = await fetch(
        `/worlds/editor/${encodeURIComponent(world.id)}?language=${encodeURIComponent(lang)}`,
        { signal: ac.signal },
      );
      const data = (await res.json()) as WorldEditorState | { ok: false; error: { code: string; message: string } };
      if (ac.signal.aborted) return;
      if (!res.ok || "error" in data) {
        const err = "error" in data ? data.error : { code: "internal", message: "" };
        setLoadError(err.message || tRef.current(err.code));
        setLoading(false);
        return;
      }
      cachedRef.current = structuredClone(data.settings);
      formRefs.current.clear();
      setEditorState(data);
      setTitle(data.title);
      setSummary(data.summary);
      setThemeId(data.theme || DEFAULT_THEME);
      setChosenMain(data.main);
      setChosenPlugins(new Set(data.plugins));
      setLoadKey((n) => n + 1);
      setLoading(false);
    } catch {
      if (ac.signal.aborted) return;
      setLoadError(tRef.current("unavailable"));
      setLoading(false);
    }
  }, [world.id]);

  useEffect(() => {
    if (!open) return;
    void loadEditor(languageRef.current);
    return () => {
      loadAbortRef.current?.abort();
      reqAbortRef.current?.abort();
    };
  }, [open, world.id, loadEditor]);

  useLayoutEffect(() => {
    if (!pendingFocus || lastFocusSeqRef.current === pendingFocus.seq) return;
    const el = document.getElementById(pendingFocus.id);
    if (el) {
      lastFocusSeqRef.current = pendingFocus.seq;
      el.focus();
    }
  }, [pendingFocus, tab]);

  useEffect(() => {
    if (banner?.tone === "destructive") {
      statusRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [banner]);

  if (!info) return null;

  const allPlugins = info.plugins;
  const mainPlugins = allPlugins.filter((p) => p.slot === "main" || p.id === editorState?.main);
  const combatPlugins = allPlugins.filter((p) => p.slot === "combat");
  const extraPlugins = allPlugins.filter((p) => !p.slot && p.id !== editorState?.main);
  const activeCombat = combatPlugins.find((p) => chosenPlugins.has(p.id))?.id ?? NO_COMBAT;

  const orderedSchemaPlugins = editorState
    ? [chosenMain, ...[...chosenPlugins].filter((id) => id !== chosenMain)].filter((id) => {
        const schema = editorState.schemas[id];
        return Boolean(schema?.properties && Object.keys(schema.properties).length > 0);
      })
    : [];

  const handleMainChange = (nextMain: string) => {
    snapshotForms();
    const prevWorld = cachedRef.current[chosenMain]?.world;
    const next = new Set(chosenPlugins);
    for (const m of mainPlugins) next.delete(m.id);
    next.add(nextMain);
    if (typeof prevWorld === "string" && cachedRef.current[nextMain]?.world === undefined) {
      cachedRef.current[nextMain] = { ...(cachedRef.current[nextMain] ?? {}), world: prevWorld };
    }
    setChosenMain(nextMain);
    setChosenPlugins(next);
  };

  const handleCombatChange = (nextCombat: string) => {
    snapshotForms();
    const next = new Set(chosenPlugins);
    for (const c of combatPlugins) next.delete(c.id);
    if (nextCombat !== NO_COMBAT) next.add(nextCombat);
    setChosenPlugins(next);
  };

  const handleExtraToggle = (pluginId: string, checked: boolean) => {
    snapshotForms();
    const next = new Set(chosenPlugins);
    if (checked) next.add(pluginId);
    else next.delete(pluginId);
    setChosenPlugins(next);
  };

  const collect = ():
    | { ok: true; payload: Record<string, Json> }
    | { ok: false; message: string; target?: RevealTarget } => {
    if (!editorState) return { ok: false, message: t("unavailable") };
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      return { ok: false, message: `${t("editor_title")}: ${t("invalid_input")}`, target: { tab: "basics", focusId: "editor-title" } };
    }

    const settings: Record<string, Record<string, Json>> = {};
    for (const id of orderedSchemaPlugins) {
      const handle = formRefs.current.get(id);
      if (handle) {
        const read = handle.read();
        if (!read.ok) return { ok: false, message: read.message, target: { tab: "plugins", pluginId: id } };
        cachedRef.current[id] = read.value;
      }
      const val = cachedRef.current[id];
      if (val && Object.keys(val).length > 0) settings[id] = val;
    }

    return {
      ok: true,
      payload: {
        version: editorState.version,
        language: editorState.language,
        title: cleanTitle,
        summary: summary.trim(),
        main: chosenMain,
        ...(editorState.first && chosenPlugins.has(editorState.first) ? { first: editorState.first } : {}),
        ...(themeId !== DEFAULT_THEME ? { theme: themeId } : {}),
        plugins: [...chosenPlugins],
        settings,
      },
    };
  };

  const revealError = (target?: RevealTarget, problems?: readonly string[]) => {
    let resolved = target;
    if (!resolved && problems?.length) {
      const matched = orderedSchemaPlugins.find((id) => problems.some((msg) => msg.includes(id)));
      if (matched) resolved = { tab: "plugins", pluginId: matched };
    }
    if (resolved) {
      snapshotForms();
      setTab(resolved.tab);
      if (resolved.pluginId) {
        const pid = resolved.pluginId;
        setRevealCounts((prev) => ({ ...prev, [pid]: (prev[pid] ?? 0) + 1 }));
      }
      if (resolved.focusId) {
        const focusId = resolved.focusId;
        setPendingFocus((prev) => ({ id: focusId, seq: (prev?.seq ?? 0) + 1 }));
      }
    }
  };

  const handleCheck = async () => {
    if (busyRef.current) return;
    const built = collect();
    if (!built.ok) {
      setBanner({ tone: "destructive", items: [built.message] });
      revealError(built.target);
      return;
    }
    reqAbortRef.current?.abort();
    const ac = new AbortController();
    reqAbortRef.current = ac;
    busyRef.current = "check";
    setBusyAction("check");
    setBanner(null);

    const res = await postApi<CheckRes>(
      `/worlds/editor/${encodeURIComponent(world.id)}/check`,
      built.payload,
      ac.signal,
    );
    if (ac.signal.aborted) return;
    busyRef.current = null;
    setBusyAction(null);

    if ("problems" in res) {
      if (res.ok) setBanner({ tone: "success", items: [t("editor_ok")] });
      else {
        setBanner({ tone: "destructive", items: res.problems });
        revealError(undefined, res.problems);
      }
    } else {
      const items = [res.error.message || t(res.error.code)];
      setBanner({ tone: "destructive", items });
      revealError(undefined, items);
    }
  };

  const isDirty = (): boolean => {
    if (!editorState) return false;
    if (title !== editorState.title || summary !== editorState.summary) return true;
    if (themeId !== (editorState.theme || DEFAULT_THEME) || chosenMain !== editorState.main) return true;
    const origPlugins = new Set(editorState.plugins);
    if (chosenPlugins.size !== origPlugins.size || [...chosenPlugins].some((id) => !origPlugins.has(id))) return true;
    for (const id of orderedSchemaPlugins) {
      const handle = formRefs.current.get(id);
      if (handle) {
        const read = handle.read();
        if (!read.ok) return true;
        if (!sameJson(read.value, editorState.settings[id] ?? {})) return true;
      } else if (!sameJson(cachedRef.current[id] ?? {}, editorState.settings[id] ?? {})) {
        return true;
      }
    }
    return false;
  };

  const dirty = isDirty();

  const requestClose = async () => {
    if (busyRef.current === "save") return;
    if (isDirty()) {
      const discard = await confirm({
        title: t("unsaved_changes"),
        description: t("editor_discard_title"),
        confirmLabel: t("discard_changes"),
        cancelLabel: t("keep_editing"),
        variant: "destructive",
      });
      if (!discard) return;
    }
    loadAbortRef.current?.abort();
    reqAbortRef.current?.abort();
    onOpenChange(false);
  };

  const requestReload = async (targetLang: string) => {
    if (targetLang === editorState?.language && !banner?.conflict) return;
    if (isDirty()) {
      const ok = await confirm({
        title: t("editor_discard_title"),
        description: t("editor_discard_body"),
        confirmLabel: t("editor_reload"),
        cancelLabel: t("cancel"),
        variant: "destructive",
      });
      if (!ok) return;
    }
    await loadEditor(targetLang);
  };

  const handleSave = async () => {
    if (busyRef.current) return;
    const built = collect();
    if (!built.ok) {
      setBanner({ tone: "destructive", items: [built.message] });
      revealError(built.target);
      return;
    }
    reqAbortRef.current?.abort();
    const ac = new AbortController();
    reqAbortRef.current = ac;
    busyRef.current = "save";
    setBusyAction("save");
    setBanner(null);

    const res = await postApi<SaveRes>(
      withLanguage(`/worlds/editor/${encodeURIComponent(world.id)}/save`, language),
      built.payload,
      ac.signal,
    );
    if (ac.signal.aborted) return;

    if ("ok" in res && res.ok) {
      try {
        await onSaved(res.id);
      } catch {
        if (!ac.signal.aborted) {
          busyRef.current = null;
          setBusyAction(null);
        }
        return;
      }
      if (ac.signal.aborted) return;
      toast(
        res.reloadFailed
          ? { title: t("studio_saved_reload_failed"), description: res.reloadError || title.trim(), variant: "warning", durationMs: 7000 }
          : { title: t("saved"), description: title.trim(), variant: "success" },
      );
      busyRef.current = null;
      onOpenChange(false);
    } else {
      busyRef.current = null;
      setBusyAction(null);
      const code = "error" in res ? res.error.code : "internal";
      const isConflict = statusOf(res) === 409 || code === "conflict";
      const items = "error" in res && res.error.message ? res.error.message.split("\n") : [t(code)];
      setBanner({ tone: "destructive", items, conflict: isConflict });
      revealError(undefined, items);
    }
  };

  const handleEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void handleSave();
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) void requestClose();
      }}
    >
      <DialogContent
        showClose={busyAction !== "save"}
        closeLabel={t("close")}
        className="h-[min(88dvh,48rem)] w-[min(96vw,52rem)]"
        data-slot="world-editor-dialog"
        onKeyDown={handleEditorKeyDown}
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <Pencil className="size-4 text-primary" aria-hidden="true" />
            <span>{`${t("editor_open")} - ${world.title}`}</span>
            <Badge variant="outline" className="covel-tabular">
              {world.id}
            </Badge>
          </DialogTitle>
          <DialogDescription>{t("author_pure_note")}</DialogDescription>
        </DialogHeader>

        {loading ? (
          <div role="status" aria-busy="true" className="flex flex-1 flex-col items-center justify-center gap-3 p-8">
            <div className="covel-working-bar h-0.5 w-40 rounded-full" aria-hidden="true" />
            <span className="text-xs text-muted-foreground">{t("author_working")}</span>
          </div>
        ) : loadError || !editorState ? (
          <div className="flex-1 p-5">
            <Alert
              variant="destructive"
              action={
                <Button variant="secondary" size="sm" onClick={() => void loadEditor(language)}>
                  <RefreshCw aria-hidden="true" />
                  {t("retry")}
                </Button>
              }
            >
              {loadError ?? t("unavailable")}
            </Alert>
          </div>
        ) : (
          <Tabs
            data-slot="world-editor"
            value={tab}
            onValueChange={(next) => {
              snapshotForms();
              setTab(next as "basics" | "plugins");
            }}
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-2.5">
              <TabsList>
                <TabsTrigger value="basics">{t("world")}</TabsTrigger>
                <TabsTrigger value="plugins">
                  {t("plugin_settings")}
                  <Badge variant="outline" className="covel-tabular ms-1.5 px-1.5 py-0 text-[10px]">
                    {orderedSchemaPlugins.length}
                  </Badge>
                </TabsTrigger>
              </TabsList>

              {editorState.languages.length > 1 ? (
                <div id="editor-lang" data-slot="editor-language" className="flex items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">{t("language")}</span>
                  {editorState.languages.length <= 4 ? (
                    <SegmentedControl
                      size="sm"
                      aria-label={t("language")}
                      disabled={busyAction !== null}
                      value={editorState.language}
                      options={editorState.languages.map((code) => ({ value: code, label: code }))}
                      onValueChange={(nextLang) => void requestReload(nextLang)}
                    />
                  ) : (
                    <Select
                      value={editorState.language}
                      onValueChange={(nextLang) => void requestReload(nextLang)}
                      disabled={busyAction !== null}
                    >
                      <SelectTrigger aria-label={t("language")} className="h-8 w-28 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {editorState.languages.map((code) => (
                          <SelectItem key={code} value={code}>
                            {code}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              ) : null}
            </div>

            <div className="covel-scroll flex-1 px-5 py-4">
              <TabsContent value="basics" forceMount className={cn("mt-0 space-y-5", tab !== "basics" && "hidden")}>
                <div className="space-y-1.5">
                  <Label htmlFor="editor-title">{t("editor_title")}</Label>
                  <Input
                    id="editor-title"
                    aria-label={t("editor_title")}
                    required
                    disabled={busyAction !== null}
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        void handleSave();
                      }
                    }}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="editor-summary">{t("editor_summary")}</Label>
                  <Textarea
                    id="editor-summary"
                    aria-label={t("editor_summary")}
                    autoGrow
                    rows={3}
                    disabled={busyAction !== null}
                    value={summary}
                    onChange={(e) => setSummary(e.target.value)}
                  />
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="editor-theme">{t("theme")}</Label>
                    <Select value={themeId} onValueChange={setThemeId} disabled={busyAction !== null}>
                      <SelectTrigger id="editor-theme" aria-label={t("theme")}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={DEFAULT_THEME}>{t("follow_world")}</SelectItem>
                        {info.themes.map((th) => (
                          <SelectItem key={th.id} value={th.id}>
                            {th.title}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {mainPlugins.length > 1 ? (
                    <div className="space-y-1.5">
                      <Label htmlFor="editor-main">{t("narrator_slot")}</Label>
                      <Select value={chosenMain} onValueChange={handleMainChange} disabled={busyAction !== null}>
                        <SelectTrigger id="editor-main" aria-label={t("narrator_slot")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {mainPlugins.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.title}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}

                  {combatPlugins.length > 0 ? (
                    <div className="space-y-1.5">
                      <Label htmlFor="editor-combat">{t("combat_slot")}</Label>
                      <Select value={activeCombat} onValueChange={handleCombatChange} disabled={busyAction !== null}>
                        <SelectTrigger id="editor-combat" aria-label={t("combat_slot")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value={NO_COMBAT}>{t("combat_none")}</SelectItem>
                          {combatPlugins.map((p) => (
                            <SelectItem key={p.id} value={p.id}>
                              {p.title}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  ) : null}
                </div>

                {extraPlugins.length > 0 ? (
                  <fieldset className="space-y-2 border-0 p-0">
                    <legend className="text-xs font-medium text-muted-foreground">{t("extra_plugins")}</legend>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                      {extraPlugins.map((plugin) => {
                        const enabled = chosenPlugins.has(plugin.id);
                        return (
                          <label
                            key={plugin.id}
                            title={plugin.summary}
                            className={cn(
                              "flex cursor-pointer items-center justify-between gap-2 rounded-sm border px-3 py-2 text-xs transition-colors",
                              enabled
                                ? "border-primary/40 bg-primary/8 text-foreground"
                                : "border-border bg-secondary/40 text-muted-foreground hover:border-input hover:text-foreground",
                            )}
                          >
                            <span className="truncate font-medium">{plugin.title}</span>
                            <Switch
                              checked={enabled}
                              disabled={busyAction !== null}
                              onCheckedChange={(v) => handleExtraToggle(plugin.id, v)}
                              aria-label={plugin.title}
                            />
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                ) : null}
              </TabsContent>

              <TabsContent value="plugins" forceMount className={cn("mt-0 space-y-3", tab !== "plugins" && "hidden")}>
                {orderedSchemaPlugins.map((pluginId) => {
                  const pluginInfo = allPlugins.find((p) => p.id === pluginId);
                  const values = cachedRef.current[pluginId] ?? {};
                  return (
                    <PluginSchemaCard
                      key={`${loadKey}:${pluginId}`}
                      pluginId={pluginId}
                      title={pluginInfo?.title ?? pluginId}
                      schema={editorState.schemas[pluginId]!}
                      values={values}
                      labels={pluginInfo?.labels}
                      defaultOpen={pluginId === chosenMain || Object.keys(values).length > 0}
                      revealCount={revealCounts[pluginId] ?? 0}
                      disabled={busyAction !== null}
                      onChange={(next) => {
                        cachedRef.current[pluginId] = next;
                        setFormTick((n) => n + 1);
                      }}
                      registerRef={registerRef}
                    />
                  );
                })}
              </TabsContent>
            </div>

            {banner ? (
              <div ref={statusRef} className="border-t border-border px-5 py-2.5">
                <Alert
                  variant={banner.tone}
                  data-slot="editor-status"
                  action={
                    banner.conflict ? (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void requestReload(editorState.language)}
                      >
                        <RefreshCw aria-hidden="true" />
                        {t("editor_reload")}
                      </Button>
                    ) : undefined
                  }
                >
                  <div className="space-y-1">
                    {banner.items.map((msg, idx) => (
                      <p key={idx}>{msg}</p>
                    ))}
                  </div>
                </Alert>
              </div>
            ) : null}

            <DialogFooter>
              <ActionBar
                className="w-full"
                dirty={dirty}
                dirtyLabel={t("unsaved_changes")}
                start={
                  <Button
                    variant="outline"
                    loading={busyAction === "check"}
                    disabled={busyAction !== null}
                    onClick={() => void handleCheck()}
                  >
                    {banner?.tone === "success" ? (
                      <CheckCircle2 className="text-success" aria-hidden="true" />
                    ) : (
                      <ShieldCheck aria-hidden="true" />
                    )}
                    {busyAction === "check" ? t("editor_checking") : t("editor_check")}
                  </Button>
                }
                end={
                  <>
                    <Button variant="ghost" disabled={busyAction === "save"} onClick={() => void requestClose()}>
                      {t("cancel")}
                    </Button>
                    <Button
                      variant="primary"
                      loading={busyAction === "save"}
                      disabled={busyAction !== null}
                      onClick={() => void handleSave()}
                    >
                      <Save aria-hidden="true" />
                      {busyAction === "save" ? t("editor_saving") : t("save")}
                    </Button>
                  </>
                }
              />
            </DialogFooter>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}
