import { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ComponentRenderer } from "@json-render/react";
import { RepeatScopeProvider, useStateStore } from "@json-render/react";
import { clsx } from "clsx";
import { Search } from "lucide-react";
import {
  asArray,
  asOptionArray,
  filterItems,
  resolveIcon,
  resolvePath,
  useI18nResolver,
  type FilterTab,
} from "./helpers.js";

// ── Color accents shared by Tabs ────────────────────────────────────────────

const tabColorAccents: Record<string, string> = {
  red: "border-red-600 text-red-700 dark:border-red-400 dark:text-red-300",
  amber:
    "border-amber-600 text-amber-800 dark:border-amber-400 dark:text-amber-300",
  blue: "border-blue-600 text-blue-700 dark:border-blue-400 dark:text-blue-300",
  green:
    "border-green-600 text-green-800 dark:border-green-400 dark:text-green-300",
  purple:
    "border-purple-600 text-purple-700 dark:border-purple-400 dark:text-purple-300",
  cyan: "border-cyan-600 text-cyan-800 dark:border-cyan-400 dark:text-cyan-300",
};

/**
 * Tabs — visual tab strip with optional icon + color accent.
 * Standalone usage binds the active value via `$bindState`; FilterContainer
 * uses it as a controlled child driven by local React state.
 *
 * Optional `counts: Record<string, number>` suffixes each tab label with
 * `(N)` where N is `counts[tab.value] ?? 0`. Zero values still render,
 * which gives an honest "empty tab" signal instead of hiding it.
 */
export const Tabs: ComponentRenderer = ({ element, bindings }) => {
  const resolve = useI18nResolver();
  const fallbackPrefix = useId();
  const tabs = asOptionArray(element.props?.tabs) as unknown as FilterTab[];
  const value = (element.props?.value as string) ?? tabs[0]?.value ?? "";
  const counts = element.props?.counts as Record<string, number> | undefined;
  const { set } = useStateStore();
  const bindPath = bindings?.value;
  const onChange = element.props?.__onChange as
    ((next: string) => void) | undefined;
  const tabPrefix =
    (element.props?.__tabPrefix as string | undefined) ?? fallbackPrefix;
  const panelId = element.props?.__panelId as string | undefined;
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIdx = tabs.findIndex((tab) => tab.value === value);
  const rovingIdx = activeIdx >= 0 ? activeIdx : 0;

  const activateTab = (tabValue: string) => {
    if (onChange) onChange(tabValue);
    else if (bindPath) set(bindPath, tabValue);
  };

  return (
    <div
      role="tablist"
      className="flex flex-wrap gap-2 border-b border-border pb-1"
    >
      {tabs.map((tab, index) => {
        const active = value === tab.value;
        const TabIcon = resolveIcon(tab.icon);
        const accent = active && tab.color ? tabColorAccents[tab.color] : "";
        const count = counts ? (counts[tab.value] ?? 0) : undefined;
        return (
          <button
            key={tab.value}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            id={`${tabPrefix}-tab-${index}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={panelId}
            tabIndex={index === rovingIdx ? 0 : -1}
            onClick={() => activateTab(tab.value)}
            onKeyDown={(e) => {
              if (tabs.length === 0) return;
              let nextIndex: number | null = null;
              if (e.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
              else if (e.key === "ArrowLeft")
                nextIndex = (index - 1 + tabs.length) % tabs.length;
              else if (e.key === "Home") nextIndex = 0;
              else if (e.key === "End") nextIndex = tabs.length - 1;
              if (nextIndex === null) return;
              e.preventDefault();
              const nextTab = tabs[nextIndex];
              if (!nextTab) return;
              activateTab(nextTab.value);
              tabRefs.current[nextIndex]?.focus();
            }}
            className={clsx(
              "inline-flex items-center gap-1 ui-eyebrow px-2.5 py-1 text-[11px] border-b-2 -mb-1.25 rounded-t-(--radius-control) transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? clsx("text-foreground", accent || "border-foreground")
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {TabIcon && <TabIcon className="w-3 h-3" aria-hidden="true" />}
            {resolve(tab.label)}
            {count !== undefined && (
              <span className="text-[10px] text-muted-foreground ml-0.5 font-mono">
                ({count})
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};

/**
 * Owns search and tab state. plugin-panel-spec lowers props.itemTemplate to
 * lazy children; each row renders them under json-render's public repeat
 * scope, with the existing state, directives and action handlers intact.
 */
export function createFilterContainer(
  getRenderer: (name: string) => ComponentRenderer | undefined,
): ComponentRenderer {
  const FilterContainer: ComponentRenderer = ({
    element,
    children,
    bindings,
  }) => {
    const { t } = useTranslation();
    const resolve = useI18nResolver();
    const containerId = useId();
    const tabPrefix = `${containerId}-tabs`;
    const panelId = `${containerId}-panel`;
    // Same unvalidated-spec rules as every other renderer. These three deserve
    // the guard more than most: they are only touched on interaction (the first
    // search keystroke, a tab click), so a bad shape renders fine and then
    // throws once the player types.
    const items = asArray(element.props?.items);
    const searchPlaceholder = resolve(element.props?.searchPlaceholder);
    const searchFields = asArray(element.props?.searchFields).filter(
      (field): field is string => typeof field === "string",
    );
    const filterField =
      typeof element.props?.filterField === "string"
        ? element.props.filterField
        : undefined;
    const filterTabs = asOptionArray(
      element.props?.filterTabs,
    ) as unknown as FilterTab[];
    const itemKeyField =
      typeof element.props?.itemKeyField === "string"
        ? element.props.itemKeyField
        : undefined;
    const emptyMessage = resolve(element.props?.emptyMessage);
    const showSearch =
      element.props?.showSearch !== false && searchFields.length > 0;
    const showTabs = element.props?.showTabs !== false && filterTabs.length > 0;
    const showCounts = (element.props?.showCounts as boolean) ?? false;
    const footerRaw = element.props?.footer;

    const initialFilter = filterTabs[0]?.value ?? "all";
    const [searchQuery, setSearchQuery] = useState("");
    const [activeFilter, setActiveFilter] = useState(initialFilter);

    const itemsArray = Array.isArray(items) ? items : [];

    const filtered = useMemo(
      () =>
        filterItems(
          itemsArray.map((item, index) => ({ item, index })),
          searchQuery,
          searchFields.map((field) => `item/${field}`),
          filterField ? `item/${filterField}` : undefined,
          activeFilter,
        ),
      [itemsArray, searchQuery, searchFields, filterField, activeFilter],
    );

    // Per-tab counts are computed from the raw (unfiltered) items so that the
    // number next to each tab always reflects "how many items belong to this
    // category in total", independent of the current search query.
    const tabCounts = useMemo(() => {
      if (!showCounts) return undefined;
      const counts: Record<string, number> = {};
      for (const tab of filterTabs) counts[tab.value] = 0;
      for (const item of itemsArray) {
        const fieldValue = filterField
          ? resolvePath(item, filterField)
          : undefined;
        const key = String(fieldValue ?? "");
        for (const tab of filterTabs) {
          if (tab.value === "all" || tab.value === key) {
            counts[tab.value] = (counts[tab.value] ?? 0) + 1;
          }
        }
      }
      return counts;
    }, [showCounts, itemsArray, filterField, filterTabs]);

    const SearchIcon = Search;

    const fallbackEmpty =
      filterField || searchQuery ? t("common.noMatch") : t("common.noData");
    const activeTabIndex = Math.max(
      0,
      filterTabs.findIndex((tab) => tab.value === activeFilter),
    );
    const activeTabId = showTabs
      ? `${tabPrefix}-tab-${activeTabIndex}`
      : undefined;

    return (
      <div className="flex flex-col gap-2">
        {showSearch && (
          <div className="relative">
            <SearchIcon
              aria-hidden="true"
              className="absolute left-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder || t("common.search", "Search")}
              className="ui-input-shell w-full bg-background border border-border pl-7 pr-3 py-1.5 text-xs outline-none focus:ring-1 focus:ring-ring text-foreground placeholder:text-muted-foreground"
            />
          </div>
        )}
        {showTabs && (
          <Tabs
            element={{
              type: "Tabs",
              props: {
                tabs: filterTabs,
                value: activeFilter,
                __onChange: setActiveFilter,
                __tabPrefix: tabPrefix,
                __panelId: panelId,
                counts: tabCounts,
              },
            }}
            emit={() => {}}
            on={() => ({
              emit: () => {},
              shouldPreventDefault: false,
              bound: false,
            })}
          />
        )}
        <div
          id={showTabs ? panelId : undefined}
          role={showTabs ? "tabpanel" : undefined}
          aria-labelledby={activeTabId}
          className="flex flex-col gap-2"
        >
          {filtered.length === 0 && (
            <p className="ui-empty-copy text-xs text-center py-4 mx-auto">
              {emptyMessage || fallbackEmpty}
            </p>
          )}
          {bindings?.items &&
            filtered.map(({ item, index }) => {
              const keyValue = itemKeyField
                ? resolvePath(item, itemKeyField)
                : undefined;
              return (
                <RepeatScopeProvider
                  key={keyValue == null ? index : String(keyValue)}
                  item={item}
                  index={index}
                  basePath={`${bindings.items}/${index}`}
                >
                  {children}
                </RepeatScopeProvider>
              );
            })}
        </div>
        {footerRaw !== undefined && footerRaw !== null && (
          <FilterContainerFooter
            footer={footerRaw}
            totalCount={itemsArray.length}
          />
        )}
      </div>
    );
  };

  /**
   * FilterContainerFooter — renders either an i18n string footer (with
   * optional `{{count}}` substitution using the total item count) or a
   * structured `{component, props}` spec resolved against the catalog
   * registry. Kept local so the container stays declarative.
   */
  function FilterContainerFooter({
    footer,
    totalCount,
  }: {
    footer: unknown;
    totalCount: number;
  }) {
    const resolve = useI18nResolver();
    if (
      typeof footer === "object" &&
      footer !== null &&
      !Array.isArray(footer)
    ) {
      const obj = footer as Record<string, unknown>;
      const componentName = obj.component as string | undefined;
      if (componentName) {
        const Component = getRenderer(componentName);
        if (!Component) {
          return (
            <p className="text-xs text-destructive">
              FilterContainer footer: component &quot;{componentName}&quot; not
              found
            </p>
          );
        }
        const props = (obj.props as Record<string, unknown>) ?? {};
        return (
          <Component
            element={{ type: componentName, props }}
            emit={() => {}}
            on={() => ({
              emit: () => {},
              shouldPreventDefault: false,
              bound: false,
            })}
          />
        );
      }
    }
    // Treat as i18n string (string or {zh, en} map). Substitute `{{count}}`
    // with the total item count as a convenience for spec authors.
    const raw = resolve(footer);
    const rendered = raw.replace(/\{\{\s*count\s*\}\}/g, String(totalCount));
    if (!rendered) return null;
    return (
      <p className="ui-rule text-[11px] text-muted-foreground text-center pt-1 border-t border-border/60 font-mono tracking-[0.04em]">
        {rendered}
      </p>
    );
  }

  return FilterContainer;
}
