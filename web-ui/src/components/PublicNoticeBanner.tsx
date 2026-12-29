import { ShieldCheck, X } from "lucide-react";
import { useState } from "react";
import { GITHUB_URL, GitHubMark, sourceUrlOf } from "@/components/ExternalLinks.tsx";
import { IconButton } from "@/components/ui/button.tsx";
import { useApp } from "@/state/app.tsx";

const DISMISS_KEY = "covel:publicNoticeDismissed";

function readDismissed(commit?: string): string | null {
  try { return (commit ? localStorage : sessionStorage).getItem(DISMISS_KEY); } catch { return null; }
}

/** Global dismissible open-source deployment notice rendered exclusively in public mode. */
export function PublicNoticeBanner() {
  const { info, t } = useApp();
  const commit = info?.publicBuild?.commit;
  const dismissToken = commit || "session";
  const [dismissedToken, setDismissedToken] = useState<string | null>(() => readDismissed(commit));
  if (!info?.publicMode || dismissedToken === dismissToken || readDismissed(commit) === dismissToken) return null;
  const href = sourceUrlOf(info.publicBuild?.repository || GITHUB_URL, commit);
  const dismiss = () => {
    setDismissedToken(dismissToken);
    try { (commit ? localStorage : sessionStorage).setItem(DISMISS_KEY, dismissToken); } catch {}
  };
  return (
    <div role="region" aria-label={t("public_notice_source")} data-slot="public-notice" className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-[var(--header-bg)]/92 px-3 py-1.5 text-xs text-muted-foreground backdrop-blur-md sm:px-4 short-landscape:py-1">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1 short-landscape:flex-nowrap">
        <span className="inline-flex min-w-0 items-start gap-1.5 leading-snug text-foreground/90">
          <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
          <span>{t("public_notice_body")}</span>
        </span>
        <a href={href} target="_blank" rel="noopener noreferrer" data-slot="public-notice-commit" className="covel-tabular inline-flex shrink-0 items-center gap-1 rounded-sm border border-border/80 bg-secondary/75 px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary">
          <GitHubMark className="size-3" />
          <span>{commit ? t("public_notice_commit", { names: commit.slice(0, 7) }) : t("public_notice_source")}</span>
        </a>
      </div>
      <IconButton variant="ghost" size="icon-sm" data-slot="public-notice-dismiss" aria-label={t("close")} onClick={dismiss} className="shrink-0">
        <X aria-hidden="true" />
      </IconButton>
    </div>
  );
}
