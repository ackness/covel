import { Compass } from "lucide-react";
import { isPlainClick } from "@/components/Shell.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useApp } from "@/state/app.tsx";

function displayPath(raw: string): string {
  try { return decodeURI(raw); } catch { return raw; }
}

/** Dedicated theme-aware 404 error page for unknown paths and missing/deleted sessions. */
export function NotFoundView({ title, description, path, onReturnHome }: { title?: string; description?: string; path?: string | null; onReturnHome: () => void }) {
  const { t } = useApp();
  const heading = title ?? t("not_found_title");
  const body = description === undefined ? t("not_found_body") : description;
  return (
    <section
      data-slot="not-found-view"
      aria-labelledby="not-found-heading"
      className="anim-view-swap covel-scroll relative flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 py-10 sm:px-8"
    >
      <div className="relative w-full max-w-md overflow-hidden rounded-[var(--radius-lg)] border border-border bg-card/95 px-6 py-9 text-center shadow-[var(--shadow-md)] backdrop-blur-sm sm:px-9 sm:py-11">
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-primary/10 to-transparent" />
        <div className="relative flex flex-col items-center">
          <div className="mb-5 flex size-16 items-center justify-center rounded-full border border-primary/25 bg-primary/10 text-primary shadow-[var(--shadow-sm)]">
            <Compass className="size-7" aria-hidden="true" />
          </div>
          <p className="covel-tabular font-mono text-xs font-semibold tracking-[0.22em] text-primary/85 uppercase">404</p>
          <h1 id="not-found-heading" className="mt-2 text-balance font-serif text-2xl font-semibold tracking-tight text-foreground sm:text-[1.75rem]">{heading}</h1>
          {body ? <p className="mt-3 max-w-sm text-balance text-sm leading-relaxed text-muted-foreground">{body}</p> : null}
          {path ? (
            <p data-slot="not-found-path" className="mt-4 max-w-full break-all rounded-md border border-border/80 bg-secondary/65 px-3 py-1.5 font-mono text-xs text-muted-foreground">
              {displayPath(path)}
            </p>
          ) : null}
          <div className="mt-7 flex flex-wrap items-center justify-center gap-2.5">
            <Button asChild variant="primary" size="lg" data-slot="not-found-home" className="min-w-40">
              <a href="/" onClick={(e) => { if (isPlainClick(e)) { e.preventDefault(); onReturnHome(); } }}>
                <Compass aria-hidden="true" />
                {t("not_found_return_home")}
              </a>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
