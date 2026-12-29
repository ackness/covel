import type { Json } from "#kernel";
import { BookOpen, Check, FileCode2, Palette, RotateCcw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ThemeSettingMeta } from "@/api/client.ts";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { SchemaForm } from "@/components/SchemaForm.tsx";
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

type FileEntry = { path: string; kind: "text" | "binary"; bytes: number };
type ThemeOption = { id: string; title: string; modes: ("dark" | "light")[]; settings?: Record<string, ThemeSettingMeta> };
type WorldStudioStatus = {
  files?: FileEntry[];
  worldTheme?: string;
  worldThemeSettings?: Record<string, Json>;
  availableThemes?: ThemeOption[];
  hasBook?: boolean;
};
type BookInfo = {
  title: string;
  author: string;
  language: string;
  summary: string;
  chapters: { index: number; title: string; summary: string }[];
  content?: string;
};
type PatchResult = { ok: boolean; problems: string[] };

const fmtBytes = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

function cleanSettings(specs: Record<string, ThemeSettingMeta> | undefined, values: Record<string, Json> | undefined): Record<string, Json> {
  if (!specs || !values) return {};
  return Object.fromEntries(
    Object.keys(specs).sort().flatMap((k) => (Object.hasOwn(values, k) && values[k] !== specs[k]!.default ? [[k, values[k]!] as const] : [])),
  );
}

/**
 * Interactive World Pack Studio workbench:
 * - Visual: theme selector, dark/light toggle, declarative themeSettings form, live `<iframe sandbox="">` preview, Apply & Discuss.
 * - Files: direct text draft viewer/editor routed through `studio@1/patchFiles` for atomic validation and Undo support.
 * - Book (when attached): read-only chapter reader with one-click Studio director prompts for role, entry chapter, and plot branches.
 */
export function StudioWorldWorkbench({
  encodedId,
  seen,
  busy,
  onChoose,
  callDirect,
}: {
  encodedId: string;
  seen: number;
  busy: boolean;
  onChoose: ChooseHandler;
  callDirect: (name: string, input: Json, at?: number) => Promise<GameCallResult>;
}) {
  const { activeMode, language, safeMode, t } = useApp();
  const { confirm } = useConfirm();
  const [tab, setTab] = useState<"visual" | "files" | "book">("visual");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [themes, setThemes] = useState<ThemeOption[]>([]);
  const [hasBook, setHasBook] = useState(false);

  const [savedTheme, setSavedTheme] = useState("default");
  const [savedSettings, setSavedSettings] = useState<Record<string, Json>>({});
  const [draftTheme, setDraftTheme] = useState("default");
  const [draftSettings, setDraftSettings] = useState<Record<string, Json>>({});
  const [previewMode, setPreviewMode] = useState<"dark" | "light">(activeMode);
  const [applyingVisual, setApplyingVisual] = useState(false);
  const [visualNotice, setVisualNotice] = useState<{ kind: "info" | "destructive"; text: string } | null>(null);

  const [selectedPath, setSelectedPath] = useState("world.json");
  const [loadedContent, setLoadedContent] = useState("");
  const [fileDraft, setFileDraft] = useState("");
  const [loadingFile, setLoadingFile] = useState(false);
  const [applyingFile, setApplyingFile] = useState(false);
  const [fileStale, setFileStale] = useState(false);
  const [fileNotice, setFileNotice] = useState<{ kind: "info" | "warning" | "destructive"; text: string } | null>(null);

  const [bookInfo, setBookInfo] = useState<BookInfo | null>(null);
  const [selectedChapter, setSelectedChapter] = useState(1);
  const [chapterText, setChapterText] = useState("");
  const [loadingBook, setLoadingBook] = useState(false);
  const [bookError, setBookError] = useState<string | null>(null);
  const [bookRetry, setBookRetry] = useState(0);

  const mountedRef = useRef(true);
  const visualDirtyRef = useRef(false);
  const fileDirtyRef = useRef(false);
  const loadedPathRef = useRef("");
  const fileReqRef = useRef(0);
  const bookReqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const textFiles = useMemo(() => files.filter((f) => f.kind === "text"), [files]);
  const binaryFiles = useMemo(() => files.filter((f) => f.kind === "binary"), [files]);

  const savedThemeObj = useMemo(() => themes.find((x) => x.id === savedTheme), [themes, savedTheme]);
  const activeThemeObj = useMemo(() => themes.find((x) => x.id === draftTheme) ?? themes[0], [themes, draftTheme]);
  const themeOptions = useMemo(() => {
    const list = themes.map((th) => ({ value: th.id, label: th.title }));
    if (draftTheme && list.length > 0 && !list.some((o) => o.value === draftTheme)) list.push({ value: draftTheme, label: draftTheme });
    return list;
  }, [themes, draftTheme]);
  const modes = activeThemeObj?.modes.length ? activeThemeObj.modes : (["dark", "light"] as ("dark" | "light")[]);
  const specs = activeThemeObj?.settings;
  const schemaBundle = useMemo(() => (specs && Object.keys(specs).length > 0 ? themeSettingsToSchema(specs) : null), [specs]);

  const effectiveSettings = useMemo(
    () => (specs ? Object.fromEntries(Object.entries(specs).map(([k, sp]) => [k, Object.hasOwn(draftSettings, k) ? draftSettings[k]! : (sp.default as Json)])) : {}),
    [specs, draftSettings],
  );
  const normSaved = useMemo(() => cleanSettings(savedThemeObj?.settings, savedSettings), [savedThemeObj?.settings, savedSettings]);
  const normDraft = useMemo(() => cleanSettings(specs, effectiveSettings), [specs, effectiveSettings]);
  const visualDirty = draftTheme !== savedTheme || JSON.stringify(normDraft) !== JSON.stringify(normSaved);
  visualDirtyRef.current = visualDirty;

  const fileDirty = fileDraft !== loadedContent;
  fileDirtyRef.current = fileDirty;

  useEffect(() => {
    let alive = true;
    void callDirect("studio@1/status", null).then((res) => {
      if (!alive || !res.ok || !res.value || typeof res.value !== "object") return;
      const st = res.value as WorldStudioStatus;
      const nextFiles = st.files ?? [], nextThemes = st.availableThemes ?? [];
      const nextSavedTheme = st.worldTheme || "default", nextSavedSettings = st.worldThemeSettings ?? {};
      setFiles(nextFiles);
      setThemes(nextThemes);
      setHasBook(Boolean(st.hasBook));
      if (!st.hasBook) setTab((cur) => (cur === "book" ? "visual" : cur));
      setSavedTheme(nextSavedTheme);
      setSavedSettings(nextSavedSettings);
      if (!visualDirtyRef.current) {
        setDraftTheme(nextSavedTheme);
        setDraftSettings(nextSavedSettings);
        const match = nextThemes.find((x) => x.id === nextSavedTheme);
        if (match?.modes.length) setPreviewMode((cur) => (match.modes.includes(cur) ? cur : match.modes[0]!));
      }
      const nextTexts = nextFiles.filter((f) => f.kind === "text");
      if (nextTexts.length > 0) {
        setSelectedPath((cur) => (nextTexts.some((f) => f.path === cur) ? cur : (nextTexts.find((f) => f.path === "world.json")?.path ?? nextTexts[0]!.path)));
      }
    });
    return () => { alive = false; };
  }, [encodedId, seen, callDirect]);

  const handleSelectTheme = (nextId: string) => {
    setDraftTheme(nextId);
    setVisualNotice(null);
    setDraftSettings(nextId === savedTheme ? savedSettings : {});
    const match = themes.find((x) => x.id === nextId);
    if (match?.modes.length) setPreviewMode((cur) => (match.modes.includes(cur) ? cur : match.modes[0]!));
  };

  const previewSrc = useMemo(() => {
    const params = new URLSearchParams({ language, mode: previewMode, theme: draftTheme, v: String(seen) });
    if (safeMode) params.set("safe", "1");
    if (!safeMode && Object.keys(effectiveSettings).length > 0) params.set("s", JSON.stringify(effectiveSettings));
    return `/studio/${encodedId}/theme-preview?${params.toString()}`;
  }, [encodedId, language, previewMode, draftTheme, seen, safeMode, effectiveSettings]);

  const handleApplyVisual = useCallback(async () => {
    if (busy || applyingVisual || !visualDirty) return;
    setApplyingVisual(true);
    setVisualNotice(null);
    try {
      const readRes = await callDirect("studio@1/readFile", { path: "world.json" });
      if (!mountedRef.current) return;
      if (!readRes.ok || !readRes.value || typeof readRes.value !== "object") {
        setVisualNotice({ kind: "destructive", text: readRes.ok ? t("unavailable") : readRes.message });
        return;
      }
      let manifest: Record<string, Json>;
      try {
        const parsed = JSON.parse((readRes.value as { content?: string }).content ?? "");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid");
        manifest = parsed as Record<string, Json>;
      } catch {
        setVisualNotice({ kind: "destructive", text: t("studio_visual_json_error") });
        return;
      }
      const cleaned = cleanSettings(specs, effectiveSettings);
      if (draftTheme === "default" && Object.keys(cleaned).length === 0) {
        delete manifest.theme;
        delete manifest.themeSettings;
      } else {
        manifest.theme = draftTheme;
        if (Object.keys(cleaned).length > 0) manifest.themeSettings = cleaned;
        else delete manifest.themeSettings;
      }
      const patchRes = await callDirect("studio@1/patchFiles", { changes: [{ path: "world.json", content: `${JSON.stringify(manifest, null, 2)}\n` }] }, seen);
      if (!mountedRef.current) return;
      if (!patchRes.ok) { setVisualNotice({ kind: "destructive", text: patchRes.message }); return; }
      const out = patchRes.value as PatchResult;
      setSavedTheme(draftTheme);
      setSavedSettings(cleaned);
      setDraftSettings(cleaned);
      setVisualNotice(out.ok ? { kind: "info", text: t("studio_visual_applied") } : { kind: "destructive", text: out.problems.slice(0, 3).join("; ") });
    } finally {
      if (mountedRef.current) setApplyingVisual(false);
    }
  }, [applyingVisual, busy, callDirect, draftTheme, effectiveSettings, seen, specs, t, visualDirty]);

  const loadDraftFile = useCallback((path: string, force = false) => {
    if (!path) return;
    if (!force && loadedPathRef.current === path && fileDirtyRef.current) { setFileStale(true); return; }
    const req = ++fileReqRef.current;
    setLoadingFile(true);
    setFileStale(false);
    void callDirect("studio@1/readFile", { path }).then((res) => {
      if (!mountedRef.current || fileReqRef.current !== req) return;
      setLoadingFile(false);
      if (res.ok && res.value && typeof res.value === "object") {
        const content = (res.value as { content?: string }).content ?? "";
        loadedPathRef.current = path;
        setLoadedContent(content);
        setFileDraft(content);
        setFileNotice(null);
      } else if (!res.ok) {
        setFileNotice({ kind: "destructive", text: res.message });
      }
    });
  }, [callDirect]);

  useEffect(() => {
    if (tab !== "files" || !selectedPath) return;
    loadDraftFile(selectedPath, loadedPathRef.current !== selectedPath);
  }, [tab, selectedPath, seen, loadDraftFile]);

  const handleSelectFile = useCallback(async (next: string) => {
    if (next === selectedPath) return;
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
    setSelectedPath(next);
    setFileNotice(null);
    setFileStale(false);
  }, [confirm, selectedPath, t]);

  const handleApplyFile = useCallback(async () => {
    if (busy || applyingFile || !fileDirty || !selectedPath) return;
    setApplyingFile(true);
    setFileNotice(null);
    try {
      const res = await callDirect("studio@1/patchFiles", { changes: [{ path: selectedPath, content: fileDraft }] }, seen);
      if (!mountedRef.current) return;
      if (!res.ok) { setFileNotice({ kind: "destructive", text: res.message }); return; }
      const out = res.value as PatchResult;
      loadedPathRef.current = selectedPath;
      setLoadedContent(fileDraft);
      setFileStale(false);
      setFileNotice(out.ok
        ? { kind: "info", text: t("studio_file_applied_ok") }
        : { kind: "warning", text: `${t("studio_file_applied_issues", { count: out.problems.length })}: ${out.problems.slice(0, 3).join("; ")}` });
    } finally {
      if (mountedRef.current) setApplyingFile(false);
    }
  }, [applyingFile, busy, callDirect, fileDirty, fileDraft, seen, selectedPath, t]);

  useEffect(() => {
    if (tab !== "book" || !hasBook) return;
    const req = ++bookReqRef.current;
    setLoadingBook(true);
    setBookError(null);
    void callDirect("studio@1/book", { chapter: selectedChapter }).then((res) => {
      if (!mountedRef.current || bookReqRef.current !== req) return;
      setLoadingBook(false);
      if (res.ok && res.value && typeof res.value === "object") {
        const info = res.value as BookInfo;
        setBookInfo(info);
        setChapterText(info.content ?? "");
        if (info.chapters.length > 0 && selectedChapter > info.chapters.length) setSelectedChapter(1);
      } else if (!res.ok) {
        setBookError(res.message);
      }
    });
  }, [tab, hasBook, selectedChapter, bookRetry, callDirect]);

  const currentChapter = bookInfo?.chapters.find((c) => c.index === selectedChapter) ?? bookInfo?.chapters[0];
  const activeThemeTitle = activeThemeObj?.title ?? draftTheme;

  return (
    <section data-slot="studio-world-workbench" className="card min-w-0 space-y-3 overflow-hidden rounded-md border border-transparent bg-card p-3 shadow-[var(--card-shadow)]">
      <div className="flex items-center justify-between gap-2">
        <h2 className="truncate text-xs font-semibold text-foreground">{t("studio_workbench_title")}</h2>
        {visualDirty || fileDirty ? <Badge variant="outline" className="shrink-0 text-[10px]">{t("unsaved_changes")}</Badge> : null}
      </div>

      <Tabs value={tab} onValueChange={(v) => setTab(v as "visual" | "files" | "book")} className="space-y-3">
        <TabsList className={hasBook ? "grid h-auto w-full grid-cols-3 gap-1 bg-secondary/50 p-0.5" : "grid h-auto w-full grid-cols-2 gap-1 bg-secondary/50 p-0.5"}>
          <TabsTrigger value="visual" className="gap-1 px-2 py-1 text-xs"><Palette className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{t("studio_tab_visual")}</span></TabsTrigger>
          <TabsTrigger value="files" className="gap-1 px-2 py-1 text-xs"><FileCode2 className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{t("studio_tab_files")}</span></TabsTrigger>
          {hasBook ? <TabsTrigger value="book" className="gap-1 px-2 py-1 text-xs"><BookOpen className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{t("studio_tab_book")}</span></TabsTrigger> : null}
        </TabsList>

        <TabsContent value="visual" data-slot="studio-visual-panel" className="mt-0 space-y-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <Label htmlFor={`studio-world-theme-${encodedId}`} className="text-[11px] text-muted-foreground">{t("studio_visual_theme")}</Label>
              <SelectField id={`studio-world-theme-${encodedId}`} aria-label={t("studio_visual_theme")} value={draftTheme} onValueChange={handleSelectTheme} disabled={busy || applyingVisual || themeOptions.length === 0} options={themeOptions} />
            </div>
            {modes.length > 1 ? (
              <SegmentedControl size="sm" aria-label={t("studio_theme_preview")} value={previewMode} options={[{ value: "dark", label: t("dark_mode") }, { value: "light", label: t("light_mode") }]} onValueChange={(next) => setPreviewMode(next as "dark" | "light")} />
            ) : null}
          </div>

          {safeMode ? <Alert variant="warning">{t("studio_theme_preview_safe")}</Alert> : null}

          {schemaBundle && !safeMode ? (
            <div className="rounded-sm border border-border/70 bg-secondary/25 px-2.5 py-1.5">
              <SchemaForm compact key={`${encodedId}:${draftTheme}:${Object.keys(specs ?? {}).join(",")}`} schema={schemaBundle.schema} values={effectiveSettings} labels={schemaBundle.labels} onChange={(next) => { setVisualNotice(null); setDraftSettings(next); }} />
            </div>
          ) : null}

          <iframe data-slot="studio-world-preview" sandbox="" title={t("studio_theme_preview")} src={previewSrc} className="h-80 w-full rounded-sm border border-border bg-background" />
          {visualNotice ? <Alert variant={visualNotice.kind}>{visualNotice.text}</Alert> : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="primary" size="xs" disabled={busy || applyingVisual || !visualDirty} loading={applyingVisual} onClick={() => void handleApplyVisual()}>
              <Check aria-hidden="true" />{t("studio_visual_apply")}
            </Button>
            {visualDirty ? (
              <Button type="button" variant="ghost" size="xs" disabled={applyingVisual} onClick={() => { setDraftTheme(savedTheme); setDraftSettings(savedSettings); setVisualNotice(null); }}>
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
            <SelectField id={`studio-file-select-${encodedId}`} aria-label={t("studio_file_select")} value={selectedPath} onValueChange={(next) => void handleSelectFile(next)} disabled={applyingFile || textFiles.length === 0} options={textFiles.map((f) => ({ value: f.path, label: `${f.path} (${fmtBytes(f.bytes)})` }))} />
          </div>

          {fileStale ? (
            <Alert variant="warning" action={<Button type="button" variant="secondary" size="xs" onClick={() => loadDraftFile(selectedPath, true)}><RotateCcw aria-hidden="true" />{t("studio_file_reload")}</Button>}>
              {t("studio_file_stale")}
            </Alert>
          ) : null}

          <Textarea aria-label={selectedPath || t("studio_file_select")} rows={12} spellCheck={false} disabled={loadingFile || applyingFile || !selectedPath} value={fileDraft} onChange={(e) => { setFileDraft(e.target.value); setFileNotice(null); }} className="min-h-48 resize-y font-mono text-xs leading-relaxed" />
          {fileNotice ? <Alert variant={fileNotice.kind}>{fileNotice.text}</Alert> : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <Button type="button" variant="primary" size="xs" disabled={busy || applyingFile || loadingFile || !fileDirty} loading={applyingFile} onClick={() => void handleApplyFile()}>
              <Check aria-hidden="true" />{t("studio_file_apply")}
            </Button>
            <Button type="button" variant="ghost" size="xs" disabled={applyingFile || !fileDirty} onClick={() => { setFileDraft(loadedContent); setFileNotice(null); setFileStale(false); }}>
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
            {bookError ? (
              <Alert variant="destructive" action={<Button type="button" variant="secondary" size="xs" onClick={() => setBookRetry((n) => n + 1)}><RotateCcw aria-hidden="true" />{t("retry")}</Button>}>
                {bookError}
              </Alert>
            ) : bookInfo ? (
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
                      <SelectField id={`studio-book-chapter-${encodedId}`} aria-label={t("studio_book_chapter")} value={String(selectedChapter)} onValueChange={(val) => setSelectedChapter(Number(val))} disabled={loadingBook} options={bookInfo.chapters.map((ch) => ({ value: String(ch.index), label: `${ch.index}. ${ch.title}` }))} />
                    </div>
                    <div className="covel-scroll max-h-52 overflow-y-auto rounded-sm border border-border/70 bg-secondary/25 p-2.5 text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words">
                      {loadingBook ? t("loading") : (chapterText || currentChapter?.summary || "")}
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
            ) : (
              <p className="text-xs text-muted-foreground">{loadingBook ? t("loading") : t("studio_book_empty")}</p>
            )}
          </TabsContent>
        ) : null}
      </Tabs>
    </section>
  );
}
