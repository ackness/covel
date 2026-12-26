import type { Json } from "#kernel";
import { Sparkles } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { defaultTranslateTarget } from "@/lib/headless.ts";
import { useApp } from "@/state/app.tsx";
import { useToast } from "@/state/toast.tsx";

export type AuthorMode = "create" | "revise" | "translate";
type AuthorRes = { ok: true; id: string; worlds: Start["worlds"]; reloadFailed?: boolean; reloadError?: string };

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
}: {
  open: boolean;
  mode: AuthorMode;
  world?: WorldInfo;
  onOpenChange: (open: boolean) => void;
  onDone: (id: string) => Promise<void>;
}) {
  const { info, language, t } = useApp();
  const { confirm } = useConfirm();
  const { toast } = useToast();

  const availableLangs = [...new Set([...(info?.languages ?? []), "en", "zh", "ja", "ru"])];
  const baseLang = availableLangs.includes(language) ? language : language.split("-")[0]!.toLowerCase();
  const initialLang =
    mode === "translate"
      ? defaultTranslateTarget(world?.languages, language, availableLangs)
      : (availableLangs.includes(baseLang) ? baseLang : "en");

  const [prompt, setPrompt] = useState("");
  const [slug, setSlug] = useState("");
  const [gameplay, setGameplay] = useState<string>(() => info?.gameplayPacks[0]?.id ?? "story");
  const [targetLang, setTargetLang] = useState<string>(initialLang);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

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
  const hasDraft = mode !== "translate" && prompt.trim().length > 0;

  const requestClose = async () => {
    if (submittingRef.current || hasDraft) {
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
    submittingRef.current = false;
    onOpenChange(false);
  };

  const handleClose = (nextOpen: boolean) => {
    if (!nextOpen) void requestClose();
    else onOpenChange(true);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submittingRef.current) return;
    if (mode !== "translate" && !prompt.trim()) {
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

            {mode !== "translate" ? (
              <div className="space-y-1.5">
                <Label htmlFor="author-prompt">{promptLabel}</Label>
                <Textarea
                  id="author-prompt"
                  autoGrow
                  rows={4}
                  required
                  disabled={submitting}
                  placeholder={promptLabel}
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
                    disabled={submitting}
                    placeholder="my-world"
                    value={slug}
                    onChange={(e) => setSlug(e.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="author-gameplay">{t("gameplay_pack")}</Label>
                  <Select value={gameplay} onValueChange={setGameplay} disabled={submitting}>
                    <SelectTrigger id="author-gameplay" aria-label={t("gameplay_pack")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {info.gameplayPacks.map((pack) => (
                        <SelectItem key={pack.id} value={pack.id}>
                          {pack.title}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : null}

            {mode !== "revise" ? (
              <div className="space-y-1.5">
                <Label htmlFor="author-language">
                  {t(mode === "translate" ? "author_target_lang" : "language")}
                </Label>
                <Select value={targetLang} onValueChange={setTargetLang} disabled={submitting}>
                  <SelectTrigger
                    id="author-language"
                    aria-label={t(mode === "translate" ? "author_target_lang" : "language")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {availableLangs.map((code) => (
                      <SelectItem key={code} value={code}>
                        {`${languageDisplayName(code, language)} (${code})`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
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
              dirty={!submitting && hasDraft}
              dirtyLabel={t("unsaved_changes")}
              end={
                <>
                  <Button variant="ghost" onClick={() => handleClose(false)}>
                    {t("cancel")}
                  </Button>
                  <Button type="submit" variant="primary" loading={submitting}>
                    {submitting ? t("author_working") : t("author_submit")}
                  </Button>
                </>
              }
            />
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
