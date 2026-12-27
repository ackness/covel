import type { Json, ReadableBlock } from "#kernel";
import { Fragment, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { AssetImage } from "@/components/AssetImage.tsx";
import { KeyCap } from "@/components/KeyCap.tsx";
import { openLightboxFromElement } from "@/components/MediaLightbox.tsx";
import { MediaView, safeHttpUrl } from "@/components/MediaView.tsx";
import { MeterBar } from "@/components/patterns.tsx";
import { Button } from "@/components/ui/button.tsx";
import { matchDialogueLine, parseInline, type CastMember, type Inline } from "@/lib/headless.ts";
import { cn } from "@/lib/utils";
import { FormBlock } from "./FormBlock.tsx";

export type ChooseHandler = (option: { call: string; input: Json }, choiceKey?: string) => void | Promise<void>;

const REMARK_PLUGINS = [remarkGfm];
const safeMarkdownUrl = (url: string): string => safeHttpUrl(url)?.href ?? "";

const MD_COMPONENTS: Components = {
  h1: ({ children }) => <h1 className="mt-4 mb-1.5 text-lg font-semibold tracking-tight text-foreground">{children}</h1>,
  h2: ({ children }) => <h2 className="mt-3.5 mb-1.5 text-base font-semibold tracking-tight text-foreground">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-3 mb-1 text-sm font-semibold tracking-tight text-foreground">{children}</h3>,
  ul: ({ children }) => <ul className="my-2 list-disc space-y-1 ps-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 ps-5">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  blockquote: ({ children }) => <blockquote className="my-3 space-y-2">{children}</blockquote>,
  hr: () => <hr className="my-5 border-border" />,
  pre: ({ children }) => (
    <pre data-slot="md-code-block" className="my-3 overflow-x-auto rounded-md border border-border bg-secondary/60 p-3 font-mono text-xs leading-relaxed text-foreground [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-inherit">
      {children}
    </pre>
  ),
  code: ({ children }) => <code className="rounded-sm bg-secondary px-1 py-0.5 font-mono text-[0.88em]">{children}</code>,
  table: ({ children }) => (
    <div data-slot="md-table" className="my-3 overflow-x-auto rounded-md border border-border">
      <table className="w-full border-collapse text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="border-b border-border bg-secondary/50 text-foreground">{children}</thead>,
  tr: ({ children }) => <tr className="border-b border-border/50 last:border-b-0">{children}</tr>,
  th: ({ children }) => <th className="px-2.5 py-1.5 text-start font-semibold">{children}</th>,
  td: ({ children }) => <td className="px-2.5 py-1.5 align-top">{children}</td>,
  input: ({ type, checked }) => (type === "checkbox" ? <input type="checkbox" checked={Boolean(checked)} readOnly disabled className="me-1.5 align-middle accent-primary" /> : null),
  a: ({ href, children }) =>
    href && safeHttpUrl(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer" data-slot="md-link" className="font-medium text-primary underline underline-offset-2 hover:opacity-85">
        {children}
      </a>
    ) : (
      <span data-slot="md-blocked-link" className="text-muted-foreground">{children}</span>
    ),
  img: ({ alt }) => (alt ? <span className="text-xs text-muted-foreground">{alt}</span> : null),
};

function SafeMarkdown({ text }: { text: string }) {
  return <Markdown remarkPlugins={REMARK_PLUGINS} urlTransform={safeMarkdownUrl} components={MD_COMPONENTS}>{text}</Markdown>;
}

/** Counts visual character units (CJK/fullwidth = 2) so descriptive Chinese or English card values stack cleanly. */
function visualLength(text: string): number {
  let n = 0;
  for (const ch of text) n += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
  return n;
}

export function renderInline(nodes: Inline[]): ReactNode {
  return nodes.map((node, i) => {
    if (typeof node === "string") return <Fragment key={i}>{node}</Fragment>;
    if (node.type === "br") return <br key={i} />;
    return node.type === "em" ? <em key={i}>{node.text}</em> : <strong key={i}>{node.text}</strong>;
  });
}

type CastChunk = { type: "md"; text: string } | { type: "dialogue"; speaker?: string; avatar?: string; lines: string[] };

/** Splits story markdown into safe GFM narration runs and matched cast dialogue beats (ignoring lines inside code fences). */
function splitCastMarkdown(text: string, cast: readonly CastMember[], streaming: boolean): CastChunk[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const chunks: CastChunk[] = [];
  let buf: string[] = [];
  let fence: { ch: string; len: number } | null = null;
  const flush = () => {
    const joined = buf.join("\n").trim();
    if (joined) chunks.push({ type: "md", text: joined });
    buf = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fenceHit = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceHit) {
      const mark = fenceHit[1]!;
      const rest = fenceHit[2]!;
      if (!fence) {
        if (mark[0] === "~" || !rest.includes("`")) fence = { ch: mark[0]!, len: mark.length };
      } else if (mark[0] === fence.ch && mark.length >= fence.len && /^\s*$/.test(rest)) {
        fence = null;
      }
      buf.push(line);
      continue;
    }
    const matched = !fence ? matchDialogueLine(line, cast, streaming && i === lines.length - 1) : undefined;
    if (matched) {
      flush();
      const prev = chunks.at(-1);
      if (prev?.type === "dialogue" && prev.speaker === matched.speaker && prev.avatar === matched.avatar) {
        prev.lines.push(matched.text);
      } else {
        chunks.push({ type: "dialogue", speaker: matched.speaker, avatar: matched.avatar, lines: [matched.text] });
      }
    } else {
      buf.push(line);
    }
  }
  flush();
  return chunks;
}

/** Safe React rendering of GFM story markdown, dialogue lines with avatars, and streaming caret. */
export function Prose({
  text,
  streaming = false,
  cast = [],
  loadingLabel,
  failedLabel,
  className,
}: {
  text: string;
  streaming?: boolean;
  cast?: readonly CastMember[];
  loadingLabel: string;
  failedLabel: string;
  className?: string;
}) {
  const caret = streaming ? <span className="covel-caret" aria-hidden="true" /> : null;

  if (cast.length === 0) {
    return (
      <div data-slot="prose-block" className={cn("prose covel-prose", className)}>
        {text ? <SafeMarkdown text={text} /> : null}
        {caret}
      </div>
    );
  }

  const chunks = splitCastMarkdown(text, cast, streaming);
  return (
    <div data-slot="prose-block" className={cn("prose covel-prose space-y-3", className)}>
      {chunks.map((chunk, i) => {
        const isTail = i === chunks.length - 1;
        if (chunk.type === "md") {
          return (
            <Fragment key={i}>
              <SafeMarkdown text={chunk.text} />
              {isTail ? caret : null}
            </Fragment>
          );
        }
        const { speaker, avatar, lines: speeches } = chunk;
        return (
          <div key={i} className="dialogue-line flex items-start gap-3.5 rounded-e-[var(--radius-sm)] border-s-2 border-primary/80 bg-card/55 px-3.5 py-2.5">
            {avatar !== undefined ? (
              <button type="button" data-slot="lightbox-trigger" aria-label={speaker || undefined} onClick={(e) => openLightboxFromElement(e.currentTarget, speaker ?? "")} className="mt-0.5 shrink-0 cursor-zoom-in rounded-[var(--radius-sm)] p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <AssetImage
                  assetRef={avatar}
                  alt={speaker ?? ""}
                  loadingLabel={loadingLabel}
                  failedLabel={failedLabel}
                  className="dialogue-avatar h-12 w-10 rounded-[var(--radius-sm)] border border-border/80 object-cover object-[50%_15%]"
                  fallback={<div aria-hidden="true" className="flex h-12 w-10 items-center justify-center rounded-[var(--radius-sm)] border border-border bg-secondary text-xs font-semibold text-muted-foreground">{(speaker ?? "?").slice(0, 1).toUpperCase()}</div>}
                />
              </button>
            ) : null}
            <div className="dialogue-body min-w-0 flex-1 space-y-1">
              {speaker ? <div className="dialogue-name font-sans text-xs font-semibold tracking-tight text-primary">{speaker}</div> : null}
              {speeches.map((speech, si) => {
                const isLastSpeech = isTail && si === speeches.length - 1;
                return (
                  <p key={si} className="dialogue-text">
                    {renderInline(parseInline(speech, streaming && isLastSpeech))}
                    {isLastSpeech ? caret : null}
                  </p>
                );
              })}
            </div>
          </div>
        );
      })}
      {chunks.length === 0 ? caret : null}
    </div>
  );
}

/**
 * Renders a ReadableBlock (text, card with unified MediaView & `<progress>` meters, choices, or form) while preserving
 * `[data-plugin="..."]`, `.card`, `.row`, `.choices`, and `data-slot` hooks for all themes & worlds.
 */
export function BlockView({
  block,
  plugin,
  isStory = false,
  cast = [],
  trends,
  disabled = false,
  showKeyCaps = false,
  pendingChoiceKey = null,
  onChoose,
  loadingLabel,
  failedLabel,
  className,
}: {
  block: ReadableBlock;
  plugin?: string;
  isStory?: boolean;
  cast?: readonly CastMember[];
  trends?: ReadonlyMap<string, "up" | "down">;
  disabled?: boolean;
  showKeyCaps?: boolean;
  pendingChoiceKey?: string | null;
  onChoose?: ChooseHandler;
  loadingLabel: string;
  failedLabel: string;
  className?: string;
}) {
  if (block.type === "sound") return null;

  if (block.type === "form") {
    return <FormBlock block={block} plugin={plugin} disabled={disabled} onChoose={onChoose} className={className} />;
  }

  if (block.type === "text") {
    if (isStory) {
      return (
        <div data-plugin={plugin} className={className}>
          <Prose text={block.text} cast={cast} loadingLabel={loadingLabel} failedLabel={failedLabel} />
        </div>
      );
    }
    return <p data-plugin={plugin} className={cn("message text-xs leading-relaxed text-muted-foreground", className)}>{block.text}</p>;
  }

  if (block.type === "card") {
    const media = block.media ?? (block.image !== undefined ? { kind: "image" as const, src: block.image, alt: block.title } : undefined);
    return (
      <section data-slot="side-card" data-plugin={plugin} className={cn("card min-w-0 overflow-hidden rounded-md border border-border bg-card p-3.5 shadow-[var(--card-shadow)] space-y-2.5", className)}>
        {media ? <MediaView media={media} fallbackAlt={block.title} loadingLabel={loadingLabel} failedLabel={failedLabel} /> : null}
        <h2 className="break-words text-sm font-semibold tracking-tight text-foreground">{block.title}</h2>
        {block.text !== undefined ? (
          <div className="break-words text-xs leading-relaxed text-muted-foreground space-y-1.5">
            <SafeMarkdown text={block.text} />
          </div>
        ) : null}
        {block.rows.length > 0 ? (
          <div className="min-w-0 space-y-1.5 pt-0.5">
            {block.rows.map((row, i) => {
              const key = plugin ? `${plugin}\0${block.title}\0${row.name}` : "";
              const trend = key ? trends?.get(key) : undefined;
              if (row.share !== undefined) {
                return (
                  <div key={`${row.name}-${i}`} data-slot="card-row" className="row min-w-0" data-trend={trend}>
                    <MeterBar label={row.name} valueText={row.value} share={row.share} trend={trend} />
                  </div>
                );
              }
              const stacked =
                row.value.includes("\n") ||
                visualLength(row.value) > 14 ||
                visualLength(row.name) + visualLength(row.value) > 24;
              if (stacked) {
                return (
                  <div key={`${row.name}-${i}`} data-slot="card-row" data-row-layout="stacked" className="row flex min-w-0 flex-col gap-1 border-b border-border/45 py-1.5 text-xs last:border-b-0 last:pb-0">
                    <span className="min-w-0 break-words font-medium text-foreground">{row.name}</span>
                    <span className="min-w-0 break-words whitespace-pre-line leading-relaxed text-muted-foreground">{row.value}</span>
                  </div>
                );
              }
              return (
                <div key={`${row.name}-${i}`} data-slot="card-row" data-row-layout="inline" className="row flex min-w-0 items-baseline justify-between gap-3 py-0.5 text-xs">
                  <span className="min-w-0 break-words text-muted-foreground">{row.name}</span>
                  <span className="covel-tabular shrink-0 text-end font-medium text-foreground">{row.value}</span>
                </div>
              );
            })}
          </div>
        ) : null}
      </section>
    );
  }

  if (block.type === "choices") {
    return (
      <div data-slot="choice-list" data-plugin={plugin} className={cn("choices flex flex-wrap gap-2", className)}>
        {block.options.map((option, i) => {
          const choiceKey = `${plugin ?? ""}:${option.call}:${i}`;
          return (
            <Button key={`${option.call}-${i}`} data-slot="choice-btn" variant="secondary" size="sm" loading={pendingChoiceKey === choiceKey} disabled={disabled} onClick={() => onChoose?.(option, choiceKey)} className="h-auto min-h-8 whitespace-normal py-1.5 text-start leading-snug">
              {showKeyCaps && i < 9 ? <KeyCap size="xs" className="hidden sm:inline-flex" aria-hidden="true">{i + 1}</KeyCap> : null}
              <span>{option.label}</span>
            </Button>
          );
        })}
      </div>
    );
  }

  return null;
}
