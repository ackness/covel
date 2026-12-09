import { Search, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { pluginTagLabel } from "@/lib/session-plugin-selection.js";

interface PluginSearchInputProps {
  pluginSearch: string;
  onPluginSearchChange: (value: string) => void;
  className?: string;
}

export function PluginSearchInput({
  pluginSearch,
  onPluginSearchChange,
  className = "",
}: PluginSearchInputProps) {
  const { t } = useTranslation();

  return (
    <div
      className={`flex h-9 min-w-0 items-center gap-2 rounded-(--radius-control) border border-(--rule-color) bg-(--surface-inset) px-3 transition-colors focus-within:border-(--accent-primary) ${className}`}
    >
      <Search
        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
        aria-hidden
      />
      <input
        type="search"
        value={pluginSearch}
        onChange={(event) => onPluginSearchChange(event.target.value)}
        className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/80"
        placeholder={t(
          "session.searchPlugins",
          "Search plugins, tags, capabilities",
        )}
        aria-label={t("session.searchPlugins")}
      />
      {pluginSearch.length > 0 && (
        <button
          type="button"
          onClick={() => onPluginSearchChange("")}
          aria-label={t("session.clearSearch", "Clear search")}
          className="flex size-6 shrink-0 items-center justify-center rounded-(--radius-sm) text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
    </div>
  );
}

interface PluginFilterBarProps {
  pluginSearch?: string;
  onPluginSearchChange?: (value: string) => void;
  availablePluginTags: string[];
  activePluginTags: ReadonlySet<string>;
  onTogglePluginTag: (tag: string) => void;
  /** When the sticky toolbar already carries the search input, show tags only. */
  showSearch?: boolean;
}

export function PluginFilterBar({
  pluginSearch = "",
  onPluginSearchChange,
  availablePluginTags,
  activePluginTags,
  onTogglePluginTag,
  showSearch = true,
}: PluginFilterBarProps) {
  const { t } = useTranslation();

  if (!showSearch && availablePluginTags.length === 0) return null;

  return (
    <div className="mb-3 flex flex-col gap-2">
      {showSearch && onPluginSearchChange && (
        <PluginSearchInput
          pluginSearch={pluginSearch}
          onPluginSearchChange={onPluginSearchChange}
        />
      )}
      {availablePluginTags.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {availablePluginTags.map((tag) => (
            <button
              key={tag}
              type="button"
              className={`min-h-7 shrink-0 rounded-(--radius-control) border px-2.5 text-xs transition-colors ${
                activePluginTags.has(tag)
                  ? "border-(--accent-primary)/55 bg-(--accent-primary)/12 font-medium text-foreground"
                  : "border-(--rule-color) bg-(--surface-inset)/45 text-muted-foreground hover:border-(--rule-strong-color) hover:text-foreground"
              }`}
              onClick={() => onTogglePluginTag(tag)}
              aria-pressed={activePluginTags.has(tag)}
            >
              {pluginTagLabel(tag, t)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
