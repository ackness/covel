import type { Json } from "#kernel";
import type { StudioBookInfo, StudioFileEntry } from "#contracts/studio";
import { BookOpen, Check, FileCode2, Palette, RotateCcw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import type { Start, ThemeSettingMeta } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
import type { SchemaFormHandle } from "@/components/schema-form-types.ts";
import { SegmentedControl } from "@/components/SegmentedControl.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Label } from "@/components/ui/label.tsx";
import { SelectField } from "@/components/ui/select.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import type { ChooseHandler } from "@/features/story/Prose.tsx";
import { themeSettingsToSchema } from "@/lib/theme-rescue.ts";
import { useApp, type GameCallResult } from "@/state/app.tsx";

type ThemeOption = Pick<Start["themes"][number], "id" | "title" | "modes" | "settings">;
type WorldStudioStatus = {
  files?: StudioFileEntry[];
  worldTheme?: string;
  worldThemeSettings?: Record<string, Json>;
  availableThemes?: ThemeOption[];
  hasBook?: boolean;
};
type PatchResult = { ok: boolean; problems: string[] };
type CallDirect = (name: string, input: Json, at?: number) => Promise<GameCallResult>;

export type WorldWorkbenchDraft = {
  tab: "visual" | "files" | "book";
  dirty: boolean;
  visual: {
    baseSeen: number | null;
    savedSeen: number | null;
    savedTheme: string;
    savedSettings: Record<string, Json>;
    theme: string;
    settings: Record<string, Json>;
    mode: "dark" | "light";
  };
  file: {
    selectedPath: string;
    loadedPath: string;
    loadedSeen: number | null;
    loadedContent: string;
    draft: string;
    deletedRemotely: boolean;
  };
  book: { chapter: number };
};

const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

function cleanSettings(specs: Record<string, ThemeSettingMeta> | undefined, values: Record<string, Json> | undefined): Record<string, Json> {
  if (!specs || !values) return {};
  return Object.fromEntries(
    Object.keys(specs).sort().flatMap((k) => (Object.hasOwn(values, k) && values[k] !== specs[k]!.default ? [[k, values[k]!] as const] : [])),
  );
}

function effectiveOf(specs: Record<string, ThemeSettingMeta> | undefined, values: Record<string, Json> | undefined): Record<string, Json> {
  if (!specs) return {};
  return Object.fromEntries(
    Object.entries(specs).map(([k, sp]) => [k, values && Object.hasOwn(values, k) ? values[k]! : (sp.default as Json)]),
  );
}

function patchManifestTheme(raw: string, themeId: string, specs: Record<string, ThemeSettingMeta> | undefined, values: Record<string, Json>): { ok: true; content: string; cleaned: Record<string, Json> } | { ok: false } {
  let manifest: Record<string, Json>;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
    manifest = parsed as Record<string, Json>;
  } catch {
    return { ok: false };
  }
  const cleaned = cleanSettings(specs, values);
  if (themeId === "default" && Object.keys(cleaned).length === 0) {
    delete manifest.theme;
    delete manifest.themeSettings;
  } else {
    manifest.theme = themeId;
    if (Object.keys(cleaned).length > 0) manifest.themeSettings = cleaned;
    else delete manifest.themeSettings;
  }
  return { ok: true, content: `${JSON.stringify(manifest, null, 2)}\n`, cleaned };
}

function defaultDraft(mode: "dark" | "light"): WorldWorkbenchDraft {
  return {
    tab: "visual",
    dirty: false,
    visual: { baseSeen: null, savedSeen: null, savedTheme: "default", savedSettings: {}, theme: "default", settings: {}, mode },
    file: { selectedPath: "world.json", loadedPath: "", loadedSeen: null, loadedContent: "", draft: "", deletedRemotely: false },
    book: { chapter: 1 },
  };
}

function BookReferenceTab({
  encodedId,
  busy,
  chapter,
  onChapterChange,
  onChoose,
  callDirect,
}: {
  encodedId: string;
  busy: boolean;
  chapter: number;
  onChapterChange: (chapter: number) => void;
  onChoose: ChooseHandler;
  callDirect: CallDirect;
}) {
  const { t } = useApp();
  const [bookInfo, setBookInfo] = useState<StudioBookInfo | null>(null);
  const [chapterText, setChapterText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const reqRef = useRef(0);

  useEffect(() => {
    const req = ++reqRef.current;
    setLoading(true);
    setError(null);
    void callDirect("studio@1/book", { chapter }).then((res) => {
      if (reqRef.current !== req) return;
      setLoading(false);
      if (res.ok && res.value && typeof res.value === "object") {
        const book = res.value as StudioBookInfo;
        setBookInfo(book);
        setChapterText(book.content ?? "");
        if (book.chapters.length > 0 && chapter > book.chapters.length) onChapterChange(1);
      } else if (!res.ok) {
        setError(res.message);
      }
    });
    return () => { reqRef.current += 1; };
  }, [chapter, retryTick, callDirect, onChapterChange]);

  const currentChapter = bookInfo?.chapters.find((c) => c.index === chapter) ?? bookInfo?.chapters[0];

  if (error) {
    return (
      <Alert variant="destructive" action={<Button type="button" variant="secondary" size="xs" onClick={() => setRetryTick((n) => n + 1)}><RotateCcw aria-hidden="true" />{t("retry")}</Button>}>
        {error}
      </Alert>
    );
  }
  if (!bookInfo) return <p className="text-xs text-muted-foreground">{loading ? t("loading") : t("studio_book_empty")}</p>;

  return (
    <>
      <div className="space-y-1 border-b border-border/70 pb-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="break-words text-xs font-semibold text-foreground">{bookInfo.title}</span>
          {bookInfo.author ? <span className="text-[11px] text-muted-foreground">{bookInfo.author}</span> : null}
          <Badge variant="outline" className="covel-tabular text-[10px]">{t("author_book_chapters", { count: bookInfo.chapters.length })}</Badge>
        </div>
        {bookInfo.summary ? <p className="break-words text-[11px] leading-relaxed text-muted-foreground">{bookInfo.summary}</p> : null}
      </div>

      {bookInfo.chapters.length > 0 ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <Label htmlFor={`studio-book-chapter-${encodedId}`} className="text-[11px] text-muted-foreground">{t("studio_book_chapter")}</Label>
            <SelectField id={`studio-book-chapter-${encodedId}`} aria-label={t("studio_book_chapter")} value={String(chapter)} onValueChange={(val) => onChapterChange(Number(val))} disabled={loading} options={bookInfo.chapters.map((ch) => ({ value: String(ch.index), label: `${ch.index}. ${ch.title}` }))} />
          </div>
          <div className="covel-scroll max-h-52 overflow-y-auto rounded-sm border border-border/70 bg-secondary/25 p-2.5 text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words">
            {loading ? t("loading") : (chapterText || currentChapter?.summary || "")}
          </div>
          {currentChapter ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" variant="primary" size="xs" disabled={busy} onClick={() => void onChoose({ call: "main@1/respond", input: { text: t("studio_book_use_chapter_prompt", { count: currentChapter.index, names: currentChapter.title }) } })}>
                <Sparkles aria-hidden="true" />{t("studio_book_use_chapter")}
              </Button>
              <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={() => void onChoose({ call: "main@1/respond", input: { text: t("studio_book_plan_role_prompt", { count: currentChapter.index, names: currentChapter.title }) } })}>
                {t("studio_book_plan_role")}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/**
 * Interactive World Pack Studio workbench:
 * - Visual: theme selector, dark/light toggle, declarative themeSettings form, live `<iframe sandbox="">` preview, Apply & Discuss.
 * - Files: direct text draft viewer/editor routed through `studio@1/patchFiles` with base-revision optimistic concurrency & Undo support.
 * - Book (when attached): read-only chapter reader with one-click Studio director prompts for role, entry chapter, and plot branches.
 */
export function StudioWorldWorkbench({
  encodedId,
  seen,
  busy,
  draftRef,
  onChoose,
  callDirect,
}: {
  encodedId: string;
  seen: number;
  busy: boolean;
  draftRef?: RefObject<WorldWorkbenchDraft | null>;
  onChoose: ChooseHandler;
  callDirect: CallDirect;
}) {
  const { activeMode, info, language, safeMode, t } = useApp();
  const { confirm } = useConfirm();
  const headingId = useId();
  const init = draftRef?.current ?? defaultDraft(activeMode);

  const [tab, setTab] = useState<"visual" | "files" | "book">(init.tab);
  const [files, setFiles] = useState<StudioFileEntry[]>([]);
  const [statusThemes, setStatusThemes] = useState<ThemeOption[]>([]);
  const [hasBook, setHasBook] = useState(false);

  const [visual, setVisual] = useState(init.visual);
  const [applyingVisual, setApplyingVisual] = useState(false);
  const [reloadingVisual, setReloadingVisual] = useState(false);
  const [visualNotice, setVisualNotice] = useState<{ kind: "info" | "destructive"; text: string } | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusRetry, setStatusRetry] = useState(0);

  const [file, setFile] = useState(init.file);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileLoadError, setFileLoadError] = useState<string | null>(null);
  const [applyingFile, setApplyingFile] = useState(false);
  const [fileNotice, setFileNotice] = useState<{ kind: "info" | "warning" | "destructive"; text: string } | null>(null);
  const [selectedChapter, setSelectedChapter] = useState(init.book.chapter);

  const mountedRef = useRef(true);
  const schemaFormRef = useRef<SchemaFormHandle | null>(null);
  const visualRef = useRef(visual);
  const visualDirtyRef = useRef(false);
  const fileRef = useRef(file);
  const fileDirtyRef = useRef(false);
  const statusReqRef = useRef(0);
  const fileReqRef = useRef(0);
  const themesRef = useRef<ThemeOption[]>([]);
  visualRef.current = visual;
  fileRef.current = file;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Prefer UI-localized themes from `/start`, filling in any theme only returned by Studio status.
  const themes = useMemo<ThemeOption[]>(() => {
    const map = new Map<string, ThemeOption>();
    for (const th of info?.themes ?? []) map.set(th.id, th);
    for (const th of statusThemes) if (!map.has(th.id)) map.set(th.id, th);
    return [...map.values()].sort((a, b) => (a.id === "default" ? -1 : b.id === "default" ? 1 : a.id.localeCompare(b.id)));
  }, [info?.themes, statusThemes]);
  themesRef.current = themes;

  const textFiles = useMemo(() => files.filter((f) => f.kind === "text"), [files]);
  const binaryFiles = useMemo(() => files.filter((f) => f.kind === "binary"), [files]);
  const fileOptions = useMemo(() => {
    const opts = textFiles.map((f) => ({ value: f.path, label: `${f.path} (${fmtBytes(f.bytes)})` }));
    if (file.selectedPath && file.deletedRemotely && !opts.some((o) => o.value === file.selectedPath)) {
      opts.unshift({ value: file.selectedPath, label: file.selectedPath });
    }
    return opts;
  }, [textFiles, file.selectedPath, file.deletedRemotely]);

  const savedThemeObj = useMemo(() => themes.find((x) => x.id === visual.savedTheme), [themes, visual.savedTheme]);
  const activeThemeObj = useMemo(() => themes.find((x) => x.id === visual.theme) ?? themes[0], [themes, visual.theme]);
  const themeOptions = useMemo(() => {
    const list = themes.map((th) => ({ value: th.id, label: th.title }));
    if (visual.theme && list.length > 0 && !list.some((o) => o.value === visual.theme)) list.push({ value: visual.theme, label: visual.theme });
    return list;
  }, [themes, visual.theme]);
  const modes = activeThemeObj?.modes.length ? activeThemeObj.modes : (["dark", "light"] as ("dark" | "light")[]);
  const specs = activeThemeObj?.settings;
  const schemaBundle = useMemo(() => (specs && Object.keys(specs).length > 0 ? themeSettingsToSchema(specs) : null), [specs]);

  const effectiveSettings = useMemo(() => effectiveOf(specs, visual.settings), [specs, visual.settings]);
  const normSaved = useMemo(() => cleanSettings(savedThemeObj?.settings, visual.savedSettings), [savedThemeObj?.settings, visual.savedSettings]);
  const normDraft = useMemo(() => cleanSettings(specs, effectiveSettings), [specs, effectiveSettings]);
  const visualReady = visual.baseSeen !== null && visual.savedSeen !== null;
  const visualDirty = visualReady && (visual.theme !== visual.savedTheme || JSON.stringify(normDraft) !== JSON.stringify(normSaved));
  const visualStale = visualDirty && seen !== visual.baseSeen;
  visualDirtyRef.current = visualDirty;

  const fileLoaded = file.loadedPath === file.selectedPath && Boolean(file.selectedPath);
  const fileDirty = fileLoaded && file.draft !== file.loadedContent;
  const fileStale = fileDirty && (file.deletedRemotely || (file.loadedSeen !== null && seen !== file.loadedSeen));
  fileDirtyRef.current = fileDirty;

  if (draftRef) draftRef.current = { tab, dirty: visualDirty || fileDirty, visual, file, book: { chapter: selectedChapter } };

  const syncVisualControls = useCallback((nextTheme: string, nextSettings: Record<string, Json>, patch?: Partial<WorldWorkbenchDraft["visual"]>, list?: readonly ThemeOption[]) => {
    const match = (list ?? themesRef.current).find((x) => x.id === nextTheme);
    setVisual((cur) => ({
      ...cur,
      ...patch,
      theme: nextTheme,
      settings: nextSettings,
      mode: match?.modes.length && !match.modes.includes(cur.mode) ? match.modes[0]! : (patch?.mode ?? cur.mode),
    }));
    schemaFormRef.current?.reset(effectiveOf(match?.settings, nextSettings));
  }, []);

  const applyStatusSnapshot = useCallback((res: GameCallResult, forceResetVisual: boolean) => {
    if (!res.ok || !res.value || typeof res.value !== "object") {
      setStatusError(res.ok ? t("unavailable") : res.message);
      return false;
    }
    setStatusError(null);
    const st = res.value as WorldStudioStatus;
    const nextFiles = st.files ?? [], nextStatusThemes = st.availableThemes ?? [];
    const nextSavedTheme = st.worldTheme || "default", nextSavedSettings = st.worldThemeSettings ?? {};
    const statusSeen = res.seen ?? seen;
    setFiles(nextFiles);
    setStatusThemes(nextStatusThemes);
    setHasBook(Boolean(st.hasBook));
    if (!st.hasBook) setTab((cur) => (cur === "book" ? "visual" : cur));
    if (!forceResetVisual && visualDirtyRef.current) {
      setVisual((cur) => ({ ...cur, savedSeen: statusSeen, savedTheme: nextSavedTheme, savedSettings: nextSavedSettings }));
    } else {
      const merged = themesRef.current.length ? themesRef.current : nextStatusThemes;
      syncVisualControls(nextSavedTheme, nextSavedSettings, { baseSeen: statusSeen, savedSeen: statusSeen, savedTheme: nextSavedTheme, savedSettings: nextSavedSettings }, merged);
    }
    const nextTexts = nextFiles.filter((f) => f.kind === "text");
    if (nextTexts.length === 0) return true;
    setFile((cur) => {
      if (nextTexts.some((f) => f.path === cur.selectedPath)) return cur.deletedRemotely ? { ...cur, deletedRemotely: false } : cur;
      if (fileDirtyRef.current && cur.loadedPath === cur.selectedPath) return { ...cur, deletedRemotely: true };
      return { ...cur, selectedPath: nextTexts.find((f) => f.path === "world.json")?.path ?? nextTexts[0]!.path, deletedRemotely: false };
    });
    return true;
  }, [seen, syncVisualControls, t]);

  useEffect(() => {
    const req = ++statusReqRef.current;
    void callDirect("studio@1/status", null).then((res) => {
      if (!mountedRef.current || statusReqRef.current !== req) return;
      applyStatusSnapshot(res, false);
    });
  }, [encodedId, seen, statusRetry, callDirect, applyStatusSnapshot]);

  const handleReloadVisual = useCallback(async () => {
    const cur = visualRef.current;
    setVisualNotice(null);
    if (cur.savedSeen !== null && cur.savedSeen === seen && !statusError) {
      syncVisualControls(cur.savedTheme, cur.savedSettings, { baseSeen: cur.savedSeen });
      return;
    }
    if (reloadingVisual) return;
    const req = ++statusReqRef.current;
    setReloadingVisual(true);
    try {
      const res = await callDirect("studio@1/status", null);
      if (!mountedRef.current || statusReqRef.current !== req) return;
      applyStatusSnapshot(res, true);
    } finally {
      if (mountedRef.current) setReloadingVisual(false);
    }
  }, [applyStatusSnapshot, callDirect, reloadingVisual, seen, statusError, syncVisualControls]);

  const previewSrc = useMemo(() => {
    const params = new URLSearchParams({ language, mode: visual.mode, theme: visual.theme, v: String(seen) });
    if (safeMode) params.set("safe", "1");
    if (!safeMode && Object.keys(effectiveSettings).length > 0) params.set("s", JSON.stringify(effectiveSettings));
    return `/studio/${encodedId}/theme-preview?${params.toString()}`;
  }, [encodedId, language, visual.mode, visual.theme, seen, safeMode, effectiveSettings]);

  const handleApplyVisual = useCallback(async () => {
    const baseSeen = visual.baseSeen;
    if (busy || !visualReady || baseSeen === null || applyingVisual || !visualDirty || visualStale) return;
    setApplyingVisual(true);
    setVisualNotice(null);
    try {
      const readRes = await callDirect("studio@1/readFile", { path: "world.json" });
      if (!mountedRef.current) return;
      if (!readRes.ok || !readRes.value || typeof readRes.value !== "object") {
        setVisualNotice({ kind: "destructive", text: readRes.ok ? t("unavailable") : readRes.message });
        return;
      }
      if (readRes.seen !== undefined && readRes.seen !== baseSeen) { setVisualNotice({ kind: "destructive", text: t("expired") }); return; }
      const patched = patchManifestTheme((readRes.value as { content?: string }).content ?? "", visual.theme, specs, effectiveSettings);
      if (!patched.ok) { setVisualNotice({ kind: "destructive", text: t("studio_visual_json_error") }); return; }
      const patchRes = await callDirect("studio@1/patchFiles", { changes: [{ path: "world.json", content: patched.content }] }, baseSeen);
      if (!mountedRef.current) return;
      if (!patchRes.ok) { setVisualNotice({ kind: "destructive", text: patchRes.message }); return; }
      const out = patchRes.value as PatchResult;
      const nextSeen = patchRes.seen ?? seen;
      syncVisualControls(visual.theme, patched.cleaned, { baseSeen: nextSeen, savedSeen: nextSeen, savedTheme: visual.theme, savedSettings: patched.cleaned });
      setVisualNotice(out.ok ? { kind: "info", text: t("studio_visual_applied") } : { kind: "destructive", text: out.problems.slice(0, 3).join("; ") });
    } finally {
      if (mountedRef.current) setApplyingVisual(false);
    }
  }, [applyingVisual, busy, callDirect, effectiveSettings, seen, specs, syncVisualControls, t, visual.baseSeen, visual.theme, visualDirty, visualReady, visualStale]);

  const loadDraftFile = useCallback((path: string, force = false) => {
    if (!path) return;
    const cur = fileRef.current;
    if (!force && cur.loadedPath === path && (fileDirtyRef.current || cur.loadedSeen === seen)) return;
    const req = ++fileReqRef.current;
    if (cur.loadedPath !== path) {
      setFile((prev) => ({ ...prev, loadedPath: "", loadedSeen: null, loadedContent: "", draft: "" }));
    }
    setLoadingFile(true);
    setFileLoadError(null);
    void callDirect("studio@1/readFile", { path }).then((res) => {
      if (!mountedRef.current || fileReqRef.current !== req) return;
      setLoadingFile(false);
      if (res.ok && res.value && typeof res.value === "object") {
        const content = (res.value as { content?: string }).content ?? "";
        setFile((prev) => ({ ...prev, loadedPath: path, loadedSeen: res.seen ?? seen, loadedContent: content, draft: content, deletedRemotely: false }));
        setFileLoadError(null);
        setFileNotice(null);
      } else if (!res.ok) {
        setFile((prev) => ({ ...prev, loadedPath: "", loadedSeen: null }));
        setFileLoadError(res.message);
      }
    });
  }, [callDirect, seen]);

  useEffect(() => {
    if (tab !== "files" || !file.selectedPath) return;
    if (file.deletedRemotely && fileDirtyRef.current && fileRef.current.loadedPath === file.selectedPath) return;
    loadDraftFile(file.selectedPath, false);
  }, [tab, file.selectedPath, seen, file.deletedRemotely, loadDraftFile]);

  const handleSelectFile = useCallback(async (next: string) => {
    if (next === fileRef.current.selectedPath) return;
    if (fileDirtyRef.current) {
      const ok = await confirm({
        title: t("unsaved_changes"),
        description: t("editor_discard_title"),
        confirmLabel: t("discard_changes"),
        cancelLabel: t("keep_editing"),
        variant: "destructive",
      });
      if (!ok || !mountedRef.current) return;
    }
    setFile((prev) => ({ ...prev, selectedPath: next, deletedRemotely: false }));
    setFileLoadError(null);
    setFileNotice(null);
  }, [confirm, t]);

  const handleReloadFile = useCallback(() => {
    if (fileRef.current.deletedRemotely) {
      const fallback = textFiles.find((f) => f.path === "world.json")?.path ?? textFiles[0]?.path ?? "";
      setFile({ selectedPath: fallback, loadedPath: "", loadedSeen: null, loadedContent: "", draft: "", deletedRemotely: false });
      setFileNotice(null);
      if (fallback) loadDraftFile(fallback, true);
      return;
    }
    loadDraftFile(fileRef.current.selectedPath, true);
  }, [loadDraftFile, textFiles]);

  const handleApplyFile = useCallback(async () => {
    if (busy || applyingFile || !fileDirty || !fileLoaded || fileStale) return;
    setApplyingFile(true);
    setFileNotice(null);
    try {
      const cur = fileRef.current;
      const res = await callDirect("studio@1/patchFiles", { changes: [{ path: cur.selectedPath, content: cur.draft }] }, cur.loadedSeen ?? seen);
      if (!mountedRef.current) return;
      if (!res.ok) { setFileNotice({ kind: "destructive", text: res.message }); return; }
      const out = res.value as PatchResult;
      setFile((prev) => ({ ...prev, loadedPath: cur.selectedPath, loadedSeen: res.seen ?? seen, loadedContent: cur.draft, deletedRemotely: false }));
      setFileNotice(out.ok
        ? { kind: "info", text: t("studio_file_applied_ok") }
        : { kind: "warning", text: `${t("studio_file_applied_issues", { count: out.problems.length })}: ${out.problems.slice(0, 3).join("; ")}` });
    } finally {
      if (mountedRef.current) setApplyingFile(false);
    }
  }, [applyingFile, busy, callDirect, fileDirty, fileLoaded, fileStale, seen, t]);

  const activeThemeTitle = activeThemeObj?.title ?? visual.theme;

  return (
    <section data-slot="studio-world-workbench" className="card min-w-0 space-y-3 overflow-hidden rounded-md border border-transparent bg-card p-3 shadow-[var(--card-shadow)]">
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="truncate text-xs font-semibold text-foreground">{t("studio_workbench_title")}</h2>
        {visualDirty || fileDirty ? <Badge variant="outline" className="shrink-0 text-[10px]">{t("unsaved_changes")}</Badge> : null}
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "visual" | "files" | "book")} className="space-y-3">
        <TabsList aria-labelledby={headingId} className={hasBook ? "grid h-auto w-full grid-cols-3 gap-1 bg-secondary/50 p-0.5" : "grid h-auto w-full grid-cols-2 gap-1 bg-secondary/50 p-0.5"}>
          <TabsTrigger value="visual" className="gap-1 px-2 py-1 text-xs"><Palette className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{t("studio_tab_visual")}</span></TabsTrigger>
          <TabsTrigger value="files" className="gap-1 px-2 py-1 text-xs"><FileCode2 className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{t("studio_tab_files")}</span></TabsTrigger>
          {hasBook ? <TabsTrigger value="book" className="gap-1 px-2 py-1 text-xs"><BookOpen className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{t("studio_tab_book")}</span></TabsTrigger> : null}
        </TabsList>

        <TabsContent value="visual" data-slot="studio-visual-panel" className="mt-0 space-y-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <Label htmlFor={`studio-world-theme-${encodedId}`} className="text-[11px] text-muted-foreground">{t("studio_visual_theme")}</Label>
              <SelectField id={`studio-world-theme-${encodedId}`} aria-label={t("studio_visual_theme")} value={visual.theme} onValueChange={(nextId) => { setVisualNotice(null); syncVisualControls(nextId, nextId === visual.savedTheme ? visual.savedSettings : {}); }} disabled={busy || !visualReady || applyingVisual || reloadingVisual || themeOptions.length === 0} options={themeOptions} />
            </div>
            {modes.length > 1 ? (
              <SegmentedControl size="sm" aria-label={t("studio_theme_preview")} value={visual.mode} options={[{ value: "dark", label: t("dark_mode") }, { value: "light", label: t("light_mode") }]} onValueChange={(next) => setVisual((cur) => ({ ...cur, mode: next as "dark" | "light" }))} />
            ) : null}
          </div>

          {safeMode ? <Alert variant="warning">{t("studio_theme_preview_safe")}</Alert> : null}
          {statusError ? (
            <Alert variant="destructive" action={<Button type="button" variant="secondary" size="xs" onClick={() => setStatusRetry((n) => n + 1)}><RotateCcw aria-hidden="true" />{t("retry")}</Button>}>
              {statusError}
            </Alert>
          ) : null}
          {visualStale ? (
            <Alert variant="warning" action={<Button type="button" variant="secondary" size="xs" loading={reloadingVisual} onClick={() => void handleReloadVisual()}><RotateCcw aria-hidden="true" />{t("studio_file_reload")}</Button>}>
              {t("studio_file_stale")}
            </Alert>
          ) : null}

          {schemaBundle && !safeMode ? (
            <div className="rounded-sm border border-border/70 bg-secondary/25 px-2.5 py-1.5">
              <SchemaForm compact formRef={schemaFormRef} disabled={busy || !visualReady || applyingVisual || reloadingVisual} key={`${encodedId}:${visual.theme}:${Object.keys(specs ?? {}).join(",")}`} schema={schemaBundle.schema} values={effectiveSettings} labels={schemaBundle.labels} onChange={(next) => { setVisualNotice(null); setVisual((cur) => ({ ...cur, settings: next })); }} />
            </div>
          ) : null}

          <iframe data-slot="studio-world-preview" sandbox="" title={t("studio_theme_preview")} src={previewSrc} className="h-80 w-full rounded-sm border border-border bg-background" />
          {visualNotice ? <Alert variant={visualNotice.kind}>{visualNotice.text}</Alert> : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="primary" size="xs" disabled={busy || !visualReady || applyingVisual || reloadingVisual || !visualDirty || visualStale} loading={applyingVisual} onClick={() => void handleApplyVisual()}>
              <Check aria-hidden="true" />{t("studio_visual_apply")}
            </Button>
            {visualDirty ? (
              <Button type="button" variant="ghost" size="xs" disabled={!visualReady || applyingVisual || reloadingVisual} loading={reloadingVisual} onClick={() => { if (visualStale) { void handleReloadVisual(); return; } syncVisualControls(visual.savedTheme, visual.savedSettings, { baseSeen: visual.savedSeen }); setVisualNotice(null); }}>
                <RotateCcw aria-hidden="true" />{t("reset_defaults")}
              </Button>
            ) : null}
            <Button type="button" variant="secondary" size="xs" disabled={busy} onClick={() => void onChoose({ call: "main@1/respond", input: { text: t("studio_visual_discuss_prompt", { names: activeThemeTitle }) } })}>
              <Sparkles aria-hidden="true" />{t("studio_visual_discuss")}
            </Button>
          </div>
        </TabsContent>

        <TabsContent value="files" data-slot="studio-file-editor" className="mt-0 space-y-2.5">
          <div className="space-y-1">
            <Label htmlFor={`studio-file-select-${encodedId}`} className="text-[11px] text-muted-foreground">{t("studio_file_select")}</Label>
            <SelectField id={`studio-file-select-${encodedId}`} aria-label={t("studio_file_select")} value={file.selectedPath} onValueChange={(next) => void handleSelectFile(next)} disabled={applyingFile || fileOptions.length === 0} options={fileOptions} />
          </div>

          {fileLoadError ? (
            <Alert variant="destructive" action={<Button type="button" variant="secondary" size="xs" onClick={() => loadDraftFile(file.selectedPath, true)}><RotateCcw aria-hidden="true" />{t("retry")}</Button>}>
              {fileLoadError}
            </Alert>
          ) : null}
          {fileStale ? (
            <Alert variant="warning" action={<Button type="button" variant="secondary" size="xs" onClick={handleReloadFile}><RotateCcw aria-hidden="true" />{t("studio_file_reload")}</Button>}>
              {t("studio_file_stale")}
            </Alert>
          ) : null}

          <Textarea aria-label={file.selectedPath || t("studio_file_select")} rows={12} spellCheck={false} disabled={loadingFile || applyingFile || !fileLoaded} readOnly={file.deletedRemotely} value={fileLoaded ? file.draft : ""} onChange={(e) => { setFile((prev) => ({ ...prev, draft: e.target.value })); setFileNotice(null); }} className="min-h-48 resize-y font-mono text-xs leading-relaxed" />
          {fileNotice ? <Alert variant={fileNotice.kind}>{fileNotice.text}</Alert> : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="primary" size="xs" disabled={busy || applyingFile || loadingFile || !fileDirty || fileStale} loading={applyingFile} onClick={() => void handleApplyFile()}>
              <Check aria-hidden="true" />{t("studio_file_apply")}
            </Button>
            <Button type="button" variant="ghost" size="xs" disabled={applyingFile || !fileDirty} onClick={() => { if (file.deletedRemotely || fileStale) { handleReloadFile(); return; } setFile((prev) => ({ ...prev, draft: prev.loadedContent })); setFileNotice(null); }}>
              <RotateCcw aria-hidden="true" />{t("reset_defaults")}
            </Button>
          </div>

          {binaryFiles.length > 0 ? (
            <div className="space-y-1 border-t border-border/70 pt-2 text-[11px] text-muted-foreground">
              <div className="font-medium text-foreground">{t("studio_file_binaries")}</div>
              <div className="flex flex-wrap gap-1">
                {binaryFiles.map((b) => <Badge key={b.path} variant="outline" className="covel-tabular font-mono text-[10px]">{`${b.path} (${fmtBytes(b.bytes)})`}</Badge>)}
              </div>
            </div>
          ) : null}
        </TabsContent>

        {hasBook ? (
          <TabsContent value="book" data-slot="studio-book-drawer" className="mt-0 space-y-2.5">
            <BookReferenceTab encodedId={encodedId} busy={busy} chapter={selectedChapter} onChapterChange={setSelectedChapter} onChoose={onChoose} callDirect={callDirect} />
          </TabsContent>
        ) : null}
      </Tabs>
    </section>
  );
}
