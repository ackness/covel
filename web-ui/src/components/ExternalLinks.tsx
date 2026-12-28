import { BookText } from "lucide-react";
import { IconButton } from "@/components/ui/button.tsx";
import { useApp } from "@/state/app.tsx";

export const GITHUB_URL = "https://github.com/ackness/covel";
export const docsUrlFor = (language: string): string =>
  language.toLowerCase().startsWith("zh") ? "https://covel.cc/docs/" : "https://covel.cc/docs/en/";
export function sourceUrlOf(repository: string, commit?: string): string {
  const base = repository.replace(/\/+$/, "");
  if (!commit) return base;
  try { return new URL(base).hostname === "github.com" ? `${base}/tree/${commit}` : base; } catch { return base; }
}

export function GitHubMark({ className = "size-4" }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 1.5C6.2 1.5 1.5 6.2 1.5 12c0 4.64 3.01 8.58 7.18 9.97.53.1.72-.23.72-.51 0-.25-.01-1.08-.01-1.96-2.92.64-3.54-1.24-3.54-1.24-.48-1.22-1.17-1.54-1.17-1.54-.95-.65.07-.64.07-.64 1.06.07 1.61 1.08 1.61 1.08.94 1.61 2.46 1.14 3.06.87.09-.68.37-1.14.67-1.4-2.33-.26-4.78-1.17-4.78-5.19 0-1.15.41-2.08 1.08-2.82-.11-.26-.47-1.33.1-2.78 0 0 .88-.28 2.89 1.08a10.1 10.1 0 0 1 5.26 0c2-1.36 2.88-1.08 2.88-1.08.58 1.45.22 2.52.11 2.78.67.74 1.08 1.67 1.08 2.82 0 4.03-2.46 4.92-4.8 5.18.38.33.72.97.72 1.95 0 1.41-.01 2.55-.01 2.9 0 .28.19.61.73.51A10.51 10.51 0 0 0 22.5 12C22.5 6.2 17.8 1.5 12 1.5Z" />
    </svg>
  );
}

/** Quiet external links to Covel's documentation and GitHub repository. */
export function ExternalProjectLinks({ size = "icon", className }: { size?: "icon" | "icon-sm"; className?: string }) {
  const { language, t } = useApp();
  const docsHref = docsUrlFor(language);
  return (
    <>
      <IconButton asChild variant="ghost" size={size} data-slot="docs-link" aria-label={t("docs_link")} title={t("docs_link")} className={className}>
        <a href={docsHref} target="_blank" rel="noopener noreferrer">
          <BookText aria-hidden="true" />
        </a>
      </IconButton>
      <IconButton asChild variant="ghost" size={size} data-slot="github-link" aria-label={t("github_link")} title={t("github_link")} className={className}>
        <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
          <GitHubMark />
        </a>
      </IconButton>
    </>
  );
}
