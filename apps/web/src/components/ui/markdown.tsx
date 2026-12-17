import { usePluginThemePart } from "@/theme-system/use-plugin-theme.js";
import type { Components } from "react-markdown";
import { importImage } from "@/lib/import-image.js";
import {
  memo,
  Suspense,
  useContext,
  useEffect,
  useState,
  useMemo,
  type ReactNode,
} from "react";
import { lazyWithRetry } from "@/lib/lazy-with-retry.js";
import { useTranslation } from "react-i18next";
import {
  ALLOWED_IMAGE_HOSTS_SETTING,
  allowHost,
  classifyImageSrc,
  ImageScopeContext,
  isHostAllowed,
  type AllowedImageHosts,
} from "@/lib/external-images.js";
import { useSetting } from "@/settings/use-settings.js";

/**
 * Restrict link targets to an explicit protocol allowlist. Anything else
 * (javascript:, data:, vbscript:, …) is dropped so rendered markdown can never
 * smuggle a script-bearing href into the DOM.
 */
const SAFE_LINK_PROTOCOLS = ["http:", "https:", "mailto:"];

function safeHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href, window.location.origin);
    return SAFE_LINK_PROTOCOLS.includes(url.protocol) ? href : undefined;
  } catch {
    // Relative/anchor links without a parseable protocol are treated as safe.
    return href.startsWith("#") || href.startsWith("/") ? href : undefined;
  }
}

/**
 * An image that is not on this app's own origin is held back: the browser
 * would request it at once and tell its host the player's address (and the
 * URL may carry text the model put there). The player loads it once, or
 * allows its host for this world.
 */
function ExternalImage({
  src,
  alt,
  host,
}: {
  src: string;
  alt?: string;
  host: string;
}) {
  const { t } = useTranslation();
  const worldId = useContext(ImageScopeContext);
  const [allowed, setAllowed] = useSetting<AllowedImageHosts>(
    ALLOWED_IMAGE_HOSTS_SETTING,
  );
  const [loaded, setLoaded] = useState(false);
  if (loaded || isHostAllowed(allowed, worldId, host)) {
    return <DownloadedImage key={src} src={src} alt={alt} />;
  }
  return (
    <span className="not-prose my-1 inline-flex max-w-full flex-col gap-1 rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
      <span>
        {t("session.externalImageHeld", { host })}
        {alt ? ` (${alt})` : ""}
      </span>
      <span className="flex flex-wrap gap-x-3 gap-y-1">
        <button
          type="button"
          className="underline underline-offset-2"
          onClick={() => setLoaded(true)}
        >
          {t("session.externalImageLoad")}
        </button>
        {worldId && (
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => void setAllowed(allowHost(allowed, worldId, host))}
          >
            {t("session.externalImageAlways", { host })}
          </button>
        )}
      </span>
    </span>
  );
}

function DownloadedImage({ src, alt }: { src: string; alt?: string }) {
  const { t } = useTranslation();
  const [data, setData] = useState<string>();
  useEffect(() => {
    let active = true;
    void importImage(src).then(
      (value) => {
        if (active) setData(value);
      },
      () => {
        if (active) setData("");
      },
    );
    return () => {
      active = false;
    };
  }, [src]);
  if (!data)
    return (
      <span>
        {alt ?? ""}
        {data === "" ? t("session.externalImageBlocked") : ""}
      </span>
    );
  return <img src={data} alt={alt ?? ""} referrerPolicy="no-referrer" />;
}

function MarkdownImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const { t } = useTranslation();
  const url = typeof src === "string" ? src : undefined;
  const source = classifyImageSrc(url, window.location.origin);
  if (source.kind === "local" && url) return <img src={url} alt={alt ?? ""} />;
  if (source.kind === "external" && url) {
    return <ExternalImage src={url} alt={alt} host={source.host} />;
  }
  return <span className="text-xs">{t("session.externalImageBlocked")}</span>;
}

// Lazy-load react-markdown + the remark chain so the (sizeable) markdown
// parser stays out of the session first-paint path and only loads when the
// first rich-text message actually renders.
const LazyReactMarkdown = lazyWithRetry(async () => {
  const [
    { default: ReactMarkdown, defaultUrlTransform },
    { default: remarkGfm },
  ] = await Promise.all([import("react-markdown"), import("remark-gfm")]);

  // The default transform drops every scheme but http(s), mailto and the like;
  // inline images and the media store's blob URLs are local and stay.
  const urlTransform = (url: string) =>
    /^(data:image\/|blob:)/i.test(url) ? url : defaultUrlTransform(url);

  const components: Components = {
    a: ({ href, children: linkChildren }) => (
      <a href={safeHref(href)} target="_blank" rel="noopener noreferrer">
        {linkChildren}
      </a>
    ),
    img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} />,
    pre: ({ children: preChildren }) => (
      <pre className="overflow-x-auto">{preChildren}</pre>
    ),
  };

  function Inner({
    children,
    themeSessionId,
    themePart = "story",
  }: {
    children: string;
    themeSessionId?: string;
    themePart?: "story" | "dialogue";
  }) {
    const part = usePluginThemePart(themeSessionId, themePart);
    const themeScope = part["data-covel-theme-scope"];
    const themedComponents = useMemo(
      () =>
        ({
          ...components,
          "covel-story-text": ({
            children: text,
          }: {
            children?: ReactNode;
          }) => <span {...part}>{text}</span>,
        }) as Components,
      [themeScope, themePart],
    );
    return (
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={urlTransform}
        components={themedComponents}
        rehypePlugins={themeScope ? [storyTextLeaves] : []}
      >
        {children}
      </ReactMarkdown>
    );
  }

  return { default: Inner };
});

function NonMemoizedMarkdown({
  children,
  themeSessionId,
  themePart = "story",
}: {
  children: string;
  themeSessionId?: string;
  themePart?: "story" | "dialogue";
}) {
  const part = usePluginThemePart(themeSessionId, themePart);
  // While the parser chunk loads, fall back to the raw text so the message is
  // never blank — it simply upgrades to formatted markdown once ready.
  return (
    <Suspense
      fallback={
        <span {...part} className="whitespace-pre-wrap">
          {children}
        </span>
      }
    >
      <LazyReactMarkdown themeSessionId={themeSessionId} themePart={themePart}>
        {children}
      </LazyReactMarkdown>
    </Suspense>
  );
}

export const Markdown = memo(
  NonMemoizedMarkdown,
  (prev, next) =>
    prev.children === next.children &&
    prev.themeSessionId === next.themeSessionId &&
    prev.themePart === next.themePart,
);

interface MarkdownNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: MarkdownNode[];
}
/** Only parser-created text leaves get a part; image consent controls are siblings. */
function storyTextLeaves() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (!node.children) return;
      node.children = node.children.map((child) => {
        // Keep structural whitespace as text: an element between paragraphs
        // would break the host's p + p spacing (and other sibling selectors).
        if (child.type === "text" && child.value?.trim())
          return {
            type: "element",
            tagName: "covel-story-text",
            properties: {},
            children: [child],
          };
        visit(child);
        return child;
      });
    };
    visit(tree);
  };
}
