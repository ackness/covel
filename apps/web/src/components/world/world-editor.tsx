import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import {
  Braces,
  MapPin,
  Users,
  Zap,
  Clock,
  Coins,
  Building2,
  Palette,
  Gamepad2,
  Flag,
  Save,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card.js";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs.js";
import { worldDimensionsSchema, type WorldDimensions } from "@covel/shared";
import {
  dimensionProblems,
  mergeDimensionDrafts,
  projectDimensionTemplates,
  type DimensionsState,
} from "./editor-helpers.js";
import { DimensionsJsonEditor } from "./dimensions-json-editor.js";
import type { WorldDataImportNotice } from "@covel/shared";
import type { WorldRecord, WorldSummary } from "@/services/api.js";
import { useWorldRecord } from "@/services/world-records.js";
import { getDataService } from "@/services/data-service.js";
import { requestConfirm } from "@/lib/confirm-channel.js";
import { emitToast } from "@/lib/toast-channel.js";
import { onWorldListRequest } from "@/lib/nav-events.js";
import { GeographyTab } from "./tabs/geography-tab.js";
import { FactionsTab } from "./tabs/factions-tab.js";
import { PowerSystemTab } from "./tabs/power-system-tab.js";
import { HistoryTab } from "./tabs/history-tab.js";
import { EconomyTab } from "./tabs/economy-tab.js";
import { SocialStructureTab } from "./tabs/social-structure-tab.js";
import { ToneTab } from "./tabs/tone-tab.js";
import { MechanicsTab } from "./tabs/mechanics-tab.js";
import { StartingConditionsTab } from "./tabs/starting-conditions-tab.js";

interface WorldEditorProps {
  world: WorldRecord;
  onSave: (updated: WorldRecord) => void;
  onCancel: () => void;
  /** Leave for the world list (the topbar's World item); default `onCancel`. */
  onExit?: () => void;
}

interface TabDef {
  id: string;
  labelKey: string;
  icon: React.ReactNode;
}

const TABS: TabDef[] = [
  {
    id: "definitions",
    labelKey: "world.dimensionDefinitions",
    icon: <Braces className="h-4 w-4" />,
  },
  {
    id: "geography",
    labelKey: "world.geography",
    icon: <MapPin className="h-4 w-4" />,
  },
  {
    id: "factions",
    labelKey: "world.factions",
    icon: <Users className="h-4 w-4" />,
  },
  {
    id: "powerSystem",
    labelKey: "world.powerSystem",
    icon: <Zap className="h-4 w-4" />,
  },
  {
    id: "history",
    labelKey: "world.history",
    icon: <Clock className="h-4 w-4" />,
  },
  {
    id: "economy",
    labelKey: "world.economy",
    icon: <Coins className="h-4 w-4" />,
  },
  {
    id: "socialStructure",
    labelKey: "world.socialStructure",
    icon: <Building2 className="h-4 w-4" />,
  },
  { id: "tone", labelKey: "world.tone", icon: <Palette className="h-4 w-4" /> },
  {
    id: "mechanics",
    labelKey: "world.mechanics",
    icon: <Gamepad2 className="h-4 w-4" />,
  },
  {
    id: "startingConditions",
    labelKey: "world.startingConditions",
    icon: <Flag className="h-4 w-4" />,
  },
];

interface WorldEditorLoaderProps {
  /** The list's summary; the editor opens on the full record. */
  world: WorldSummary;
  onSave: (updated: WorldRecord) => void;
  onCancel: () => void;
  onExit?: () => void;
}

/** Opens the editor once the world's full record (dimensions, lore) is here. */
export function WorldEditorLoader({
  world,
  onSave,
  onCancel,
  onExit,
}: WorldEditorLoaderProps) {
  const { t } = useTranslation();
  const record = useWorldRecord(world.id);
  const loaded = record.world !== null;
  const exit = useEffectEvent(() => (onExit ?? onCancel)());
  // While the record loads there is nothing to lose.
  useEffect(
    () => (loaded ? undefined : onWorldListRequest(() => exit())),
    [loaded],
  );
  if (!record.world) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <p role="status">
          {record.status === "loading"
            ? t("common.loading")
            : t("common.error")}
        </p>
        <div className="flex gap-2">
          {record.status !== "loading" && (
            <Button variant="outline" onClick={record.retry}>
              {t("common.retry")}
            </Button>
          )}
          <Button variant="outline" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <WorldEditor
      key={record.world.id}
      world={record.world}
      onSave={onSave}
      onCancel={onCancel}
      onExit={onExit}
    />
  );
}

export function WorldEditor({
  world,
  onSave,
  onCancel,
  onExit,
}: WorldEditorProps) {
  const { t } = useTranslation();
  // The definitions as loaded, or as the JSON editor last applied them.
  const [dimensions, setDimensions] = useState<WorldDimensions>(() =>
    structuredClone(world.dimensions ?? {}),
  );
  // What the form tabs edit. A draft may be incomplete while the player
  // types: nothing checks it before the save.
  const [drafts, setDrafts] = useState<DimensionsState>(() =>
    projectDimensionTemplates(dimensions),
  );
  // Keep incomplete form values and unapplied JSON in the dirty check.
  // Merged definitions alone can omit an unnamed or duplicate resource row.
  const snapshot = JSON.stringify({ dimensions, drafts });
  const [savedSnapshot, setSavedSnapshot] = useState(snapshot);
  const [jsonDrafts, setJsonDrafts] = useState<
    Record<string, { value: string; original: string }>
  >({});
  const [jsonErrors, setJsonErrors] = useState<Record<string, string>>({});
  const dirty =
    snapshot !== savedSnapshot ||
    Object.values(jsonDrafts).some(({ value, original }) => value !== original);
  const [confirming, setConfirming] = useState(false);
  // The router keeps the guard of an earlier render until the next one
  // commits, so the guard reads whether a dialog is open from a ref.
  const confirmingRef = useRef(false);
  const editorRef = useRef<object | null>(null);

  useEffect(() => {
    const editor = {};
    editorRef.current = editor;
    return () => {
      editorRef.current = null;
    };
  }, [world.id]);

  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty]);
  const [activeTab, setActiveTab] = useState("definitions");
  // Set by a save that found problems. From then on the problems follow the
  // edits, so a message goes when its field is put right.
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reverseReferenceWarnings, setReverseReferenceWarnings] = useState<
    readonly WorldDataImportNotice[]
  >([]);
  const merged = useMemo(
    () => mergeDimensionDrafts(dimensions, drafts, t),
    [dimensions, drafts, t],
  );
  const problems = useMemo(
    () => (checking ? dimensionProblems(merged, drafts, t) : undefined),
    [checking, merged, drafts, t],
  );
  const blocked =
    problems &&
    (Object.keys(problems.tabs).length > 0
      ? t("world.fixMarkedFields", "Fix the marked fields before saving.")
      : problems.other[0]);

  function mergeAppliedJson(
    baseDrafts: DimensionsState,
    next: WorldDimensions,
    comparedAgainst: WorldDimensions,
  ): { dimensions: WorldDimensions; drafts: DimensionsState } {
    const untouched = Object.entries(baseDrafts).filter(
      ([id]) =>
        JSON.stringify(next[id]?.initialValue) ===
        JSON.stringify(comparedAgainst[id]?.initialValue),
    );
    return {
      dimensions: next,
      drafts: {
        ...projectDimensionTemplates(next),
        ...Object.fromEntries(untouched),
      },
    };
  }

  // The JSON editor replaced the definitions, which is a new load: the tabs
  // get their drafts from it again. A dimension whose value the player left
  // as it was keeps its draft, which can hold more than the JSON shows (a
  // list that still needs its first entry, two resources with one name).
  function applyDefinitions(next: WorldDimensions) {
    const applied = mergeAppliedJson(drafts, next, merged);
    setDimensions(applied.dimensions);
    setDrafts(applied.drafts);
    setJsonDrafts((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => id !== activeTab),
      ),
    );
    setJsonErrors((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => id !== activeTab),
      ),
    );
  }
  const templateComponents = {
    geography: GeographyTab,
    factions: FactionsTab,
    powerSystem: PowerSystemTab,
    history: HistoryTab,
    economy: EconomyTab,
    socialStructure: SocialStructureTab,
    tone: ToneTab,
    mechanics: MechanicsTab,
    startingConditions: StartingConditionsTab,
  };

  async function handleSave() {
    let nextDimensions = dimensions;
    let nextDrafts = drafts;
    const nextJsonErrors: Record<string, string> = {};
    let firstJsonErrorTab: string | undefined;
    const appliedTabs = new Set<string>();

    for (const tab of TABS) {
      const entry = jsonDrafts[tab.id];
      if (!entry || entry.value === entry.original) continue;
      try {
        const parsed = worldDimensionsSchema.parse(JSON.parse(entry.value));
        let originalParsed: WorldDimensions = {};
        try {
          originalParsed = JSON.parse(entry.original) as WorldDimensions;
        } catch {
          originalParsed = {};
        }
        const applied = mergeAppliedJson(nextDrafts, parsed, originalParsed);
        nextDimensions = applied.dimensions;
        nextDrafts = applied.drafts;
        appliedTabs.add(tab.id);
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        nextJsonErrors[tab.id] = message;
        firstJsonErrorTab ??= tab.id;
      }
    }

    if (firstJsonErrorTab) {
      setJsonErrors(nextJsonErrors);
      const targetTab = nextJsonErrors[activeTab]
        ? activeTab
        : firstJsonErrorTab;
      setActiveTab(targetTab);
      setError(nextJsonErrors[targetTab] ?? null);
      return;
    }

    const nextMerged =
      appliedTabs.size > 0
        ? mergeDimensionDrafts(nextDimensions, nextDrafts, t)
        : merged;
    if (appliedTabs.size > 0) {
      setDimensions(nextDimensions);
      setDrafts(nextDrafts);
      setJsonDrafts((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([id]) => !appliedTabs.has(id)),
        ),
      );
      setJsonErrors({});
    }

    const found = dimensionProblems(nextMerged, nextDrafts, t);
    const problemTab = TABS.find((tab) => found.tabs[tab.id]);
    if (problemTab || found.other.length > 0) {
      setChecking(true);
      setError(null);
      // Bring a problem into view, unless the open tab already shows one.
      if (problemTab && !found.tabs[activeTab]) setActiveTab(problemTab.id);
      return;
    }
    const nextSnapshot = JSON.stringify({
      dimensions: nextDimensions,
      drafts: nextDrafts,
    });
    setSaving(true);
    setError(null);
    setReverseReferenceWarnings([]);
    try {
      const updated = await getDataService().updateWorld(world.id, {
        dimensions: nextMerged,
      });
      setSavedSnapshot(nextSnapshot);
      const warnings = updated.reverseReferenceWarnings ?? [];
      setReverseReferenceWarnings(warnings);
      if (warnings.length > 0) {
        emitToast(
          "info",
          t("world.reverseReferenceWarnings", {
            count: warnings.length,
            defaultValue: "Saved with {{count}} reference warning(s)",
          }),
          warnings.map((item) => item.message).join(" · "),
        );
      }
      onSave(updated);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : t("world.saveFailed");
      setError(message);
    } finally {
      setSaving(false);
    }
  }

  async function confirmLeave(): Promise<boolean> {
    if (saving || confirmingRef.current) return false;
    if (!dirty) return true;
    const editor = editorRef.current;
    confirmingRef.current = true;
    setConfirming(true);
    try {
      const discard = await requestConfirm({
        title: t("world.discardChangesTitle"),
        message: t("world.discardChangesMessage"),
        confirmLabel: t("world.discardChanges"),
        cancelLabel: t("world.keepEditing"),
        destructive: true,
      });
      return editorRef.current === editor && discard;
    } finally {
      confirmingRef.current = false;
      if (editorRef.current === editor) setConfirming(false);
    }
  }

  useBlocker({
    shouldBlockFn: async () => !(await confirmLeave()),
    // The editor owns its native unload guard as well as this router guard.
    enableBeforeUnload: false,
  });

  async function handleCancel() {
    if (saving || confirming) return;
    if (!dirty || (await confirmLeave())) onCancel();
  }

  // The topbar's World item does not change the route, so the router guard
  // above never sees it: ask here, as Cancel does.
  const leaveForList = useEffectEvent(async () => {
    if (saving || confirming) return;
    if (!dirty || (await confirmLeave())) (onExit ?? onCancel)();
  });
  useEffect(() => onWorldListRequest(() => void leaveForList()), []);

  return (
    <div className="h-full overflow-hidden bg-background p-3 sm:p-5 md:p-8">
      <Card className="mx-auto flex h-full max-w-6xl flex-col overflow-hidden">
        <CardHeader className="sticky top-0 z-10 flex-row flex-wrap items-center justify-between gap-3 space-y-0 border-b border-border bg-card pb-4">
          <CardTitle>{t("world.dimensions")}</CardTitle>
          <div className="flex items-center gap-2">
            {(error || blocked) && (
              <span role="alert" className="text-sm text-destructive">
                {error || blocked}
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={handleCancel}
              disabled={saving || confirming}
            >
              <X className="mr-1 h-4 w-4" />
              {t("common.cancel")}
            </Button>
            <Button
              size="sm"
              onClick={handleSave}
              disabled={saving || confirming}
            >
              <Save className="mr-1 h-4 w-4" />
              {saving ? t("common.loading") : t("common.save")}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="min-h-0 flex-1 overflow-hidden pt-4">
          {reverseReferenceWarnings.length > 0 && (
            <div
              role="status"
              data-testid="world-reverse-reference-warnings"
              className="mb-3 rounded border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm"
            >
              <p className="font-medium">
                {t("world.reverseReferenceWarnings", {
                  count: reverseReferenceWarnings.length,
                  defaultValue: "Saved with {{count}} reference warning(s)",
                })}
              </p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
                {reverseReferenceWarnings.map((warning, index) => (
                  <li key={`${warning.code ?? "warn"}-${index}`}>
                    {warning.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <fieldset disabled={saving || confirming} className="contents">
            <Tabs
              value={activeTab}
              onValueChange={setActiveTab}
              className="flex flex-col h-full"
            >
              <TabsList className="h-auto w-full justify-start gap-1 overflow-x-auto overscroll-x-contain">
                {TABS.map((tab) => {
                  const tabProblems = problems?.tabs[tab.id];
                  const errorCount =
                    (tabProblems ? Object.keys(tabProblems).length : 0) +
                    (jsonErrors[tab.id] ? 1 : 0);
                  const tabLabel = t(tab.labelKey);
                  return (
                    <TabsTrigger
                      key={tab.id}
                      value={tab.id}
                      aria-label={
                        errorCount > 0
                          ? t("world.tabWithErrors", {
                              label: tabLabel,
                              count: errorCount,
                            })
                          : tabLabel
                      }
                      className="shrink-0 gap-1.5"
                    >
                      {tab.icon}
                      <span aria-hidden="true" className="text-xs sm:text-sm">
                        {tabLabel}
                      </span>
                      {errorCount > 0 && (
                        <>
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full bg-destructive"
                          />
                          <span
                            aria-hidden="true"
                            className="text-[11px] font-semibold text-destructive"
                          >
                            {errorCount}
                          </span>
                        </>
                      )}
                    </TabsTrigger>
                  );
                })}
              </TabsList>

              {(() => {
                const activeTabDef =
                  TABS.find((tab) => tab.id === activeTab) ?? TABS[0];
                if (!activeTabDef) return null;
                return (
                  <div className="mt-3 flex items-center gap-2 border-b border-border pb-2 text-sm font-medium text-foreground sm:hidden">
                    <span aria-hidden="true" className="shrink-0">
                      {activeTabDef.icon}
                    </span>
                    <h2 data-testid="world-editor-mobile-tab-heading">
                      {t(activeTabDef.labelKey)}
                    </h2>
                  </div>
                );
              })()}

              <div className="mt-4 min-h-0 flex-1 overflow-y-auto overscroll-contain">
                {TABS.map((tab) => {
                  const id = tab.id as keyof typeof templateComponents;
                  const Component =
                    tab.id === "definitions"
                      ? undefined
                      : templateComponents[id];
                  // A tab is a form when its dimension is new or fitted the
                  // template as loaded, which is when it got its draft. The
                  // draft is not checked again here: a value that is incomplete
                  // in the middle of an edit must not swap the form for JSON
                  // under the player's cursor.
                  const hasForm = !dimensions[id] || drafts[id] !== undefined;
                  return (
                    <TabsContent value={tab.id} key={tab.id}>
                      {Component && hasForm ? (
                        <Component
                          dimensions={drafts}
                          onChange={setDrafts}
                          t={t}
                          problems={problems?.tabs[tab.id]}
                        />
                      ) : (
                        <DimensionsJsonEditor
                          dimensions={merged}
                          onChange={applyDefinitions}
                          externalError={jsonErrors[tab.id] ?? null}
                          hasUnappliedChanges={Boolean(
                            jsonDrafts[tab.id] &&
                            jsonDrafts[tab.id]!.value !==
                              jsonDrafts[tab.id]!.original,
                          )}
                          draft={
                            jsonDrafts[tab.id]?.value ??
                            JSON.stringify(merged, null, 2)
                          }
                          onDraftChange={(value) => {
                            setJsonDrafts((current) => ({
                              ...current,
                              [tab.id]: {
                                value,
                                original:
                                  current[tab.id]?.original ??
                                  JSON.stringify(merged, null, 2),
                              },
                            }));
                            if (jsonErrors[tab.id]) {
                              setJsonErrors((current) =>
                                Object.fromEntries(
                                  Object.entries(current).filter(
                                    ([id]) => id !== tab.id,
                                  ),
                                ),
                              );
                              setError(null);
                            }
                          }}
                        />
                      )}
                    </TabsContent>
                  );
                })}
              </div>
            </Tabs>
          </fieldset>
        </CardContent>
      </Card>
    </div>
  );
}
