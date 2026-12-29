import type { Json } from "#kernel";
import { BookOpen, Sparkles, Wand2, X } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { postApi, withLanguage, type Start, type WorldInfo } from "@/api/client.ts";
import { ActionBar } from "@/components/ActionBar.tsx";
import { useConfirm } from "@/components/ConfirmDialog.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Label } from "@/components/ui/label.tsx";
import { SelectField } from "@/components/ui/select.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { defaultTranslateTarget } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

export type AuthorMode = "create" | "revise" | "translate";
type AuthorRes = { ok: true; id: string; worlds: Start["worlds"]; reloadFailed?: boolean; reloadError?: string };
type ParsedBook = {
  title: string;
  author: string;
  language: string;
  summary: string;
  chapters: { id: string; title: string; summary: string; excerpt: string }[];
};
type ParseBookRes = { ok: true; book: ParsedBook } | { ok: false; error: { code: string; message: string } };

function languageDisplayName(code: string, uiLanguage: string): string {
  try {
    return new Intl.DisplayNames([uiLanguage], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

export default function WorldAuthorDialog({
  open,
  mode,
  world,
  onOpenChange,
  onDone,
  onOpenStudio,
}: {
  open: boolean;
  mode: AuthorMode;
  world?: WorldInfo;
  onOpenChange: (open: boolean) => void;
  onDone: (id: string) => Promise<void>;
  onOpenStudio?: (sessionId: string) => Promise<void>;
}) {
  const { info, language, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const [prompt, setPrompt] = useState("");
  const [slug, setSlug] = useState("");
  const [gameplay, setGameplay] = useState<string>(() => info?.gameplayPacks[0]?.id ?? "story");
  const [book, setBook] = useState<ParsedBook | null>(null);
  const [parsingBook, setParsingBook] = useState(false);

  const baseAvailableLangs = [...new Set([...(info?.languages ?? []), "en", "zh", "ja", "ru"])];
  const availableLangs = book && !baseAvailableLangs.includes(book.language) ? [...baseAvailableLangs, book.language] : baseAvailableLangs;
  const baseLang = baseAvailableLangs.includes(language) ? language : language.split("-")[0]!.toLowerCase();
  const initialLang =
    mode === "translate"
      ? defaultTranslateTarget(world?.languages, language, baseAvailableLangs)
      : (baseAvailableLangs.includes(baseLang) ? baseLang : "en");

  const [targetLang, setTargetLang] = useState<string>(initialLang);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const bookInputRef = useRef<HTMLInputElement | null>(null);
  const preBookLangRef = useRef<string>(initialLang);
  const langTouchedAfterBookRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  if (!info) return null;

  const titleText = t(`author_${mode}`);
  const promptLabel = t(mode === "revise" ? "author_request" : "author_prompt");
  const busy = submitting || parsingBook;
  const hasDraft = mode !== "translate" && (prompt.trim().length > 0 || book !== null);

  const handleBookSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || submittingRef.current) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setParsingBook(true);
    setErrorText(null);
    try {
      const res = await fetch(`/worlds/author/parse-book?name=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: file,
        signal: ac.signal,
      });
      const data = (await res.json()) as ParseBookRes;
      if (ac.signal.aborted || !mountedRef.current) return;
      if ("ok" in data && data.ok) {
        if (!book) preBookLangRef.current = targetLang;
        langTouchedAfterBookRef.current = false;
        setBook(data.book);
        setTargetLang(data.book.language);
      } else {
        const err = "error" in data ? data.error : { code: "invalid_input", message: "" };
        setErrorText(err.message ? `${t(err.code)}: ${err.message}` : t(err.code));
      }
    } catch {
      if (!ac.signal.aborted && mountedRef.current) setErrorText(t("unavailable"));
    } finally {
      if (abortRef.current === ac && mountedRef.current) setParsingBook(false);
    }
  };

  const handleOpenStudio = async () => {
    if (submittingRef.current || parsingBook || !book || !onOpenStudio) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorText(null);
    try {
      const res = await postApi<{ id: string }>(
        withLanguage("/studio", language),
        {
          kind: "world",
          mode: "blank",
          book,
          ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
          language: targetLang,
          gameplay,
          ...(slug.trim() ? { slug: slug.trim() } : {}),
        },
        ac.signal,
      );
      if (ac.signal.aborted || !mountedRef.current) return;
      if ("id" in res) {
        onOpenChange(false);
        await onOpenStudio(res.id);
      } else {
        setErrorText(res.error.message ? `${t(res.error.code)}: ${res.error.message}` : t(res.error.code));
      }
    } finally {
      if (abortRef.current === ac) {
        submittingRef.current = false;
        if (mountedRef.current) setSubmitting(false);
      }
    }
  };

  const requestClose = async () => {
    if (submittingRef.current) return;
    if (hasDraft) {
      const discard = await confirm({
        title: t("unsaved_changes"),
        description: t("editor_discard_title"),
        confirmLabel: t("discard_changes"),
        cancelLabel: t("keep_editing"),
        variant: "destructive",
      });
      if (!discard) return;
    }
    abortRef.current?.abort();
    onOpenChange(false);
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) void requestClose();
    else onOpenChange(true);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submittingRef.current || parsingBook) return;
    if (mode !== "translate" && !prompt.trim() && !(mode === "create" && book)) {
      setErrorText(`${promptLabel}: ${t("invalid_input")}`);
      return;
    }
    if (mode !== "create" && !world) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    submittingRef.current = true;
    setSubmitting(true);
    setErrorText(null);

    try {
      const payload: Record<string, Json> =
        mode === "create"
          ? {
              prompt: prompt.trim(),
              ...(book ? { book } : {}),
              language: targetLang,
              gameplay,
              ...(slug.trim() ? { slug: slug.trim() } : {}),
            }
          : mode === "revise"
            ? { slug: world!.id, request: prompt.trim(), language }
            : { slug: world!.id, targetLanguage: targetLang };

      const res = await postApi<AuthorRes>(withLanguage(`/worlds/author/${mode}`, language), payload, ac.signal);
      if (ac.signal.aborted || !mountedRef.current) return;

      if ("ok" in res && res.ok) {
        await onDone(res.id);
        if (ac.signal.aborted || !mountedRef.current) return;
        toast(
          res.reloadFailed
            ? { title: t("studio_saved_reload_failed"), description: res.reloadError || res.id, variant: "warning", durationMs: 7000 }
            : { title: t("saved"), description: res.id, variant: "success" },
        );
        onOpenChange(false);
      } else {
        const err = "error" in res ? res.error : { code: "internal", message: "" };
        setErrorText(err.message ? `${t(err.code)}: ${err.message}` : t(err.code));
      }
    } finally {
      if (abortRef.current === ac) {
        submittingRef.current = false;
        if (mountedRef.current) setSubmitting(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent data-slot="world-author" closeLabel={t("close")} className="w-[min(94vw,36rem)]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary" aria-hidden="true" />
            <span>{titleText}</span>
          </DialogTitle>
          <DialogDescription>{t("author_pure_note")}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
          <div className="covel-scroll flex-1 space-y-4 px-5 py-4">
            {world && mode !== "create" ? (
              <div className="flex flex-wrap items-center gap-2 rounded-sm border border-border bg-secondary/50 px-3 py-2 text-sm">
                <span className="font-medium text-foreground">{world.title}</span>
                <Badge variant="outline" className="covel-tabular">
                  {world.id}
                </Badge>
              </div>
            ) : null}

            {mode === "create" ? (
              <div className="space-y-2">
                <input
                  ref={bookInputRef}
                  type="file"
                  accept=".epub,.txt,.md,.markdown"
                  hidden
                  aria-label={t("author_book_pick")}
                  onChange={(e) => void handleBookSelected(e)}
                />
                {book ? (
                  <div className="flex items-start justify-between gap-2 rounded-sm border border-border bg-secondary/50 px-3 py-2 text-sm">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <BookOpen className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <span className="truncate font-medium text-foreground">{book.title}</span>
                        {book.author ? <span className="truncate text-xs text-muted-foreground">{book.author}</span> : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                        <Badge variant="outline" className="covel-tabular">{t("author_book_chapters", { count: book.chapters.length })}</Badge>
                        <Badge variant="outline">{book.language}</Badge>
                      </div>
                      {onOpenStudio ? <p className="text-xs text-muted-foreground">{t("author_book_studio_hint")}</p> : null}
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      aria-label={t("author_book_clear")}
                      onClick={() => {
                        setBook(null);
                        if (!langTouchedAfterBookRef.current || !baseAvailableLangs.includes(targetLang)) {
                          const prev = preBookLangRef.current;
                          setTargetLang(baseAvailableLangs.includes(prev) ? prev : initialLang);
                        }
                      }}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                ) : (
                  <Button type="button" variant="secondary" size="sm" disabled={busy} loading={parsingBook} onClick={() => bookInputRef.current?.click()}>
                    <BookOpen aria-hidden="true" />
                    {t("author_book_pick")}
                  </Button>
                )}
              </div>
            ) : null}

            {mode !== "translate" ? (
              <div className="space-y-1.5">
                <Label htmlFor="author-prompt">{promptLabel}</Label>
                <Textarea
                  id="author-prompt"
                  autoGrow
                  rows={4}
                  maxLength={8000}
                  required={!(mode === "create" && book)}
                  disabled={busy}
                  placeholder={mode === "create" && book ? t("author_book_prompt_hint") : promptLabel}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                />
              </div>
            ) : null}

            {mode === "create" ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="author-slug">{t("author_slug")}</Label>
                  <Input
                    id="author-slug"
                    disabled={busy}
                    placeholder="my-world"
                    value={slug}
                    onChange={(e) => setSlug(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="author-gameplay">{t("gameplay_pack")}</Label>
                  <SelectField
                    id="author-gameplay"
                    aria-label={t("gameplay_pack")}
                    value={gameplay}
                    onValueChange={setGameplay}
                    disabled={busy}
                    options={info.gameplayPacks.map((pack) => ({ value: pack.id, label: pack.title }))}
                  />
                </div>
              </div>
            ) : null}

            {mode !== "revise" ? (
              <div className="space-y-1.5">
                <Label htmlFor="author-language">
                  {t(mode === "translate" ? "author_target_lang" : "language")}
                </Label>
                <SelectField
                  id="author-language"
                  aria-label={t(mode === "translate" ? "author_target_lang" : "language")}
                  value={targetLang}
                  onValueChange={(next) => {
                    if (book) langTouchedAfterBookRef.current = true;
                    setTargetLang(next);
                  }}
                  disabled={busy}
                  options={availableLangs.map((code) => ({ value: code, label: `${languageDisplayName(code, language)} (${code})` }))}
                />
              </div>
            ) : null}

            {submitting ? (
              <div role="status" aria-live="polite" className="space-y-2 rounded-sm border border-border bg-secondary/40 px-3 py-2.5">
                <div className="covel-working-bar h-0.5 w-full rounded-full" aria-hidden="true" />
                <p className="text-xs text-muted-foreground">{t("author_working")}</p>
              </div>
            ) : null}

            {errorText ? (
              <Alert variant="destructive" data-slot="author-error">
                {errorText}
              </Alert>
            ) : null}
          </div>

          <DialogFooter>
            <ActionBar
              className="w-full"
              dirty={!busy && hasDraft}
              dirtyLabel={t("unsaved_changes")}
              end={
                <>
                  <Button variant="ghost" disabled={submitting} onClick={() => handleClose(false)}>
                    {t("cancel")}
                  </Button>
                  {mode === "create" && book && onOpenStudio ? (
                    <>
                      <Button type="submit" variant="secondary" loading={submitting} disabled={parsingBook}>
                        {submitting ? t("author_working") : t("author_submit")}
                      </Button>
                      <Button type="button" variant="primary" disabled={busy} onClick={() => void handleOpenStudio()}>
                        <Wand2 aria-hidden="true" />
                        {t("author_open_studio")}
                      </Button>
                    </>
                  ) : (
                    <Button type="submit" variant="primary" loading={submitting} disabled={parsingBook}>
                      {submitting ? t("author_working") : t("author_submit")}
                    </Button>
                  )}
                </>
              }
            />
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
