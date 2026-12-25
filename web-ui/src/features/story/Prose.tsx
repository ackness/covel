import type { Json, ReadableBlock } from "#kernel";
import { Fragment, type ReactNode } from "react";
import { AssetImage } from "@/components/AssetImage.tsx";
import { KeyCap } from "@/components/KeyCap.tsx";
import { openLightboxFromElement } from "@/components/MediaLightbox.tsx";
import { MeterBar } from "@/components/patterns.tsx";
import { Button } from "@/components/ui/button.tsx";
import { parseInline, parseProse, splitDialogueParagraph, splitProseBlocks, type CastMember, type Inline } from "@/lib/headless.ts";
import { cn } from "@/lib/utils";
import { FormBlock } from "./FormBlock.tsx";

export type ChooseHandler = (option: { call: string; input: Json }, choiceKey?: string) => void | Promise<void>;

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
    if (node.type === "em") return <em key={i}>{node.text}</em>;
    if (node.type === "strong") return <strong key={i}>{node.text}</strong>;
    return <code key={i} className="rounded-sm bg-secondary px-1 py-0.5 font-mono text-[0.88em]">{node.text}</code>;
  });
}

/** Safe React rendering of story prose, blockquotes, dialogue lines with avatars, and streaming caret. */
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
    const blocks = parseProse(text, streaming);
    return (
      <div data-slot="prose-block" className={cn("prose covel-prose", className)}>
        {blocks.map((block, i) => {
          const isLast = i === blocks.length - 1;
          if (block.type === "hr") return <hr key={i} className="my-5 border-border" />;
          if (block.type === "quote") {
            return (
              <blockquote key={i} className="my-3 space-y-2">
                {block.paragraphs.map((parts, j) => (
                  <p key={j}>
                    {renderInline(parts)}
                    {isLast && j === block.paragraphs.length - 1 ? caret : null}
                  </p>
                ))}
              </blockquote>
            );
          }
          return (
            <p key={i}>
              {renderInline(block.children)}
              {isLast ? caret : null}
            </p>
          );
        })}
        {blocks.length === 0 ? caret : null}
      </div>
    );
  }

  const { blocks: kept, tailLive } = splitProseBlocks(text, streaming);

  return (
    <div data-slot="prose-block" className={cn("prose covel-prose space-y-3", className)}>
      {kept.map((b, i) => {
        const isLastBlock = i === kept.length - 1;
        const live = tailLive && isLastBlock;
        if (b.type === "hr") return <hr key={i} className="my-5 border-border" />;
        if (b.type === "quote") {
          const parsed = parseProse(b.lines.map((l) => `> ${l}`).join("\n"), live);
          return (
            <Fragment key={i}>
              {parsed.map((qb, qi) =>
                qb.type === "quote" ? (
                  <blockquote key={qi} className="my-3 space-y-2">
                    {qb.paragraphs.map((parts, pj) => (
                      <p key={pj}>
                        {renderInline(parts)}
                        {isLastBlock && qi === parsed.length - 1 && pj === qb.paragraphs.length - 1 ? caret : null}
                      </p>
                    ))}
                  </blockquote>
                ) : null,
              )}
            </Fragment>
          );
        }
        const segments = splitDialogueParagraph(b.lines, cast, live);
        return (
          <Fragment key={i}>
            {segments.map((seg, j) => {
              const isTail = isLastBlock && j === segments.length - 1;
              const segLive = live && j === segments.length - 1;
              if (seg.type === "narration") {
                return (
                  <p key={j}>
                    {renderInline(parseInline(seg.text, segLive))}
                    {isTail ? caret : null}
                  </p>
                );
              }
              const { speaker, avatar, text: speech } = seg.line;
              return (
                <div
                  key={j}
                  className="dialogue-line flex items-start gap-3 rounded-md border border-border/70 bg-card/65 px-3.5 py-2.5 shadow-[var(--card-shadow)]"
                >
                  {avatar !== undefined ? (
                    <button type="button" data-slot="lightbox-trigger" aria-label={speaker || undefined} onClick={(e) => openLightboxFromElement(e.currentTarget, speaker ?? "")} className="mt-0.5 shrink-0 cursor-zoom-in rounded-full p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <AssetImage
                        assetRef={avatar}
                        alt={speaker ?? ""}
                        loadingLabel={loadingLabel}
                        failedLabel={failedLabel}
                        className="dialogue-avatar size-10 rounded-full border border-border object-cover"
                        fallback={<div aria-hidden="true" className="flex size-10 items-center justify-center rounded-full border border-border bg-secondary text-xs font-semibold text-muted-foreground">{(speaker ?? "?").slice(0, 1).toUpperCase()}</div>}
                      />
                    </button>
                  ) : null}
                  <div className="dialogue-body min-w-0 flex-1 space-y-0.5">
                    {speaker ? (
                      <div className="dialogue-name font-sans text-xs font-semibold tracking-tight text-primary">
                        {speaker}
                      </div>
                    ) : null}
                    <p className="dialogue-text">
                      {renderInline(parseInline(speech, segLive))}
                      {isTail ? caret : null}
                    </p>
                  </div>
                </div>
              );
            })}
          </Fragment>
        );
      })}
      {kept.length === 0 ? caret : null}
    </div>
  );
}

/**
 * Renders a V3 ReadableBlock (text, card with native `<progress>` meters, choices, or interactive form) while preserving
 * `[data-plugin="..."]`, `.card`, `.row`, `.choices`, and `data-slot` hooks for all V3 themes & worlds.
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
    return (
      <FormBlock
        block={block}
        plugin={plugin}
        disabled={disabled}
        onChoose={onChoose}
        className={className}
      />
    );
  }

  if (block.type === "text") {
    if (isStory) {
      return (
        <div data-plugin={plugin} className={className}>
          <Prose text={block.text} cast={cast} loadingLabel={loadingLabel} failedLabel={failedLabel} />
        </div>
      );
    }
    return (
      <p
        data-plugin={plugin}
        className={cn("message text-xs leading-relaxed text-muted-foreground", className)}
      >
        {block.text}
      </p>
    );
  }

  if (block.type === "card") {
    return (
      <section
        data-slot="side-card"
        data-plugin={plugin}
        className={cn(
          "card min-w-0 overflow-hidden rounded-md border border-border bg-card p-3.5 shadow-[var(--card-shadow)] space-y-2.5",
          className,
        )}
      >
        {block.image !== undefined ? (
          <button type="button" data-slot="lightbox-trigger" aria-label={block.title} onClick={(e) => openLightboxFromElement(e.currentTarget, block.title)} className="block w-full cursor-zoom-in overflow-hidden rounded-sm border border-border/60 bg-secondary/40 p-0 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <AssetImage assetRef={block.image} alt={block.title} loadingLabel={loadingLabel} failedLabel={failedLabel} className="aspect-[16/10] w-full object-cover object-[center_20%]" />
          </button>
        ) : null}
        <h2 className="break-words text-sm font-semibold tracking-tight text-foreground">{block.title}</h2>
        {block.text !== undefined ? (
          <p className="break-words text-xs leading-relaxed text-muted-foreground whitespace-pre-line">{block.text}</p>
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
                  <div
                    key={`${row.name}-${i}`}
                    data-slot="card-row"
                    data-row-layout="stacked"
                    className="row flex min-w-0 flex-col gap-1 border-b border-border/45 py-1.5 text-xs last:border-b-0 last:pb-0"
                  >
                    <span className="min-w-0 break-words font-medium text-foreground">{row.name}</span>
                    <span className="min-w-0 break-words whitespace-pre-line leading-relaxed text-muted-foreground">
                      {row.value}
                    </span>
                  </div>
                );
              }
              return (
                <div
                  key={`${row.name}-${i}`}
                  data-slot="card-row"
                  data-row-layout="inline"
                  className="row flex min-w-0 items-baseline justify-between gap-3 py-0.5 text-xs"
                >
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
      <div
        data-slot="choice-list"
        data-plugin={plugin}
        className={cn("choices flex flex-wrap gap-2", className)}
      >
        {block.options.map((option, i) => {
          const choiceKey = `${plugin ?? ""}:${option.call}:${i}`;
          const isPending = pendingChoiceKey === choiceKey;
          return (
            <Button
              key={`${option.call}-${i}`}
              data-slot="choice-btn"
              variant="secondary"
              size="sm"
              loading={isPending}
              disabled={disabled}
              onClick={() => onChoose?.(option, choiceKey)}
              className="h-auto min-h-8 whitespace-normal py-1.5 text-start leading-snug"
            >
              {showKeyCaps && i < 9 ? (
                <KeyCap size="xs" className="hidden sm:inline-flex" aria-hidden="true">
                  {i + 1}
                </KeyCap>
              ) : null}
              <span>{option.label}</span>
            </Button>
          );
        })}
      </div>
    );
  }

  return null;
}
