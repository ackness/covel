import i18n from "@/i18n";
import { Check } from "lucide-react";
import { useInputDraft } from "../use-input-draft.js";
import { useTranslation } from "react-i18next";
import {
  projectModelCapabilityForBuiltinAdapter,
  INPUT_MODALITIES,
  OUTPUT_MODALITIES,
  MODEL_FEATURES,
} from "@covel/shared";
import { ModelTokenLimits } from "./llm-token-limits.js";
import { Label } from "@/components/ui/label.js";
import {
  mergeCapability,
  type InputModality,
  type ModelCapabilityInfo,
  type ModelFeature,
  type OutputModality,
} from "@/services/api.js";

const ALL_INPUT_MODALITY_IDS = [...INPUT_MODALITIES];
const ALL_OUTPUT_MODALITY_IDS = [...OUTPUT_MODALITIES];
const ALL_FEATURE_IDS = [...MODEL_FEATURES];

const MODALITY_COLORS: Record<string, string> = {
  "in:image": "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "in:audio": "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  "in:video": "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "in:file": "bg-slate-500/15 text-slate-700 dark:text-slate-300",
  "out:image": "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "out:audio": "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  "out:embedding": "bg-teal-500/15 text-teal-800 dark:text-teal-300",
  "out:evaluation": "bg-cyan-500/15 text-cyan-800 dark:text-cyan-300",
};

const MODALITY_LABEL_KEYS: Record<string, string> = {
  "in:image": "settings.modalInImage",
  "in:audio": "settings.modalInAudio",
  "in:video": "settings.modalInVideo",
  "in:file": "settings.modalInFile",
  "out:image": "settings.modalOutImage",
  "out:audio": "settings.modalOutAudio",
  "out:embedding": "settings.modalOutEmbedding",
  "out:evaluation": "settings.modalOutEvaluation",
};

const FEATURE_LABEL_KEYS: Record<string, string> = {
  function_calling: "settings.featFunctionCalling",
  structured_output: "settings.featStructuredOutput",
  streaming: "settings.featStreaming",
  reasoning: "settings.featReasoning",
  vision: "settings.featVision",
  prompt_caching: "settings.featPromptCaching",
  web_search: "settings.featWebSearch",
  computer_use: "settings.featComputerUse",
};

export function formatTokenCount(n: number, locale = i18n.language): string {
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(n);
}

export function formatPrice(perMToken: number, locale = i18n.language): string {
  const digits = perMToken < 0.01 ? 3 : perMToken < 1 ? 2 : 1;
  return i18n.getFixedT(locale)("settings.pricePerMillionValue", {
    price: new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(perMToken),
  });
}

export function formatImagePrice(
  value: number,
  locale = i18n.language,
): string {
  return i18n.getFixedT(locale)("settings.pricePerImageValue", {
    price: new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 4,
    }).format(value),
  });
}

export function CapabilityTags({
  capability: cap,
}: {
  capability: ModelCapabilityInfo;
}) {
  const { t } = useTranslation();
  const labelFor = (key: string, fallback: string) => {
    const labelKey = MODALITY_LABEL_KEYS[key];
    return labelKey ? t(labelKey) : fallback;
  };
  const inputTags = cap.input
    .filter((m) => m !== "text")
    .map((m) => ({
      key: `in:${m}`,
      label: labelFor(`in:${m}`, m),
      color: MODALITY_COLORS[`in:${m}`],
    }))
    .filter((tag) => tag.color);
  const outputTags = cap.output
    .filter((m) => m !== "text")
    .map((m) => ({
      key: `out:${m}`,
      label: labelFor(`out:${m}`, m),
      color: MODALITY_COLORS[`out:${m}`],
    }))
    .filter((tag) => tag.color);
  const featureTags = (cap.features ?? [])
    .filter((f) => f !== "streaming")
    .map((f) => ({
      key: f,
      label: FEATURE_LABEL_KEYS[f] ? t(FEATURE_LABEL_KEYS[f]) : f,
    }));
  const hasLimits = cap.contextWindow || cap.maxOutputTokens;
  const hasPricing =
    cap.pricing && (cap.pricing.inputPerMToken || cap.pricing.perImage);
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1">
        {inputTags.map((x) => (
          <span
            key={x.key}
            className={`inline-flex items-center px-1.5 py-0.5 text-[11px] font-medium rounded-(--radius-sm) ${x.color}`}
          >
            {x.label}
          </span>
        ))}
        {outputTags.map((x) => (
          <span
            key={x.key}
            className={`inline-flex items-center px-1.5 py-0.5 text-[11px] font-medium rounded-(--radius-sm) ${x.color}`}
          >
            {x.label}
          </span>
        ))}
        {featureTags.map((x) => (
          <span
            key={x.key}
            className="inline-flex items-center px-1.5 py-0.5 text-[11px] font-medium rounded-(--radius-sm) bg-muted text-muted-foreground"
          >
            {x.label}
          </span>
        ))}
      </div>
      {(hasLimits || hasPricing) && (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground font-mono">
          {cap.contextWindow ? (
            <span title={t("settings.contextWindow", "Context Window")}>
              {t("settings.contextWindowShort", "ctx")}:{" "}
              {formatTokenCount(cap.contextWindow)}
            </span>
          ) : null}
          {cap.maxOutputTokens ? (
            <span title={t("settings.maxOutputTokens", "Max Output Tokens")}>
              {t("settings.maxOutputTokensShort", "out")}:{" "}
              {formatTokenCount(cap.maxOutputTokens)}
            </span>
          ) : null}
          {cap.pricing?.inputPerMToken != null &&
          cap.pricing?.outputPerMToken != null ? (
            <span
              title={t(
                "settings.pricingInputOutputTitle",
                "Pricing (input/output per M tokens)",
              )}
            >
              {formatPrice(cap.pricing.inputPerMToken)} /{" "}
              {formatPrice(cap.pricing.outputPerMToken)}
            </span>
          ) : cap.pricing?.perImage != null ? (
            <span title={t("settings.pricePerImage", "Price per image")}>
              {formatImagePrice(cap.pricing.perImage)}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function CapabilityEditor({
  serverCap,
  override,
  onUpdate,
  context,
  busy = false,
}: {
  serverCap: ModelCapabilityInfo | undefined;
  override: Partial<ModelCapabilityInfo> | undefined;
  onUpdate: (patch: Partial<ModelCapabilityInfo>) => Promise<boolean> | void;
  context?: { protocol: string; role: string };
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const merged = mergeCapability(serverCap, override);
  const effective =
    merged && context
      ? projectModelCapabilityForBuiltinAdapter(
          merged,
          context.protocol,
          context.role,
        )
      : merged;
  const available = context
    ? projectModelCapabilityForBuiltinAdapter(
        {
          input: ALL_INPUT_MODALITY_IDS,
          output: ALL_OUTPUT_MODALITY_IDS,
          features: ALL_FEATURE_IDS,
        },
        context.protocol,
        context.role,
      )
    : undefined;
  const currentInput = effective?.input ?? ["text"];
  const currentOutput = effective?.output ?? ["text"];
  const currentFeatures = effective?.features ?? [];
  const toggle = <T extends string>(
    list: T[],
    item: T,
    field: "input" | "output" | "features",
  ) => {
    const next = list.includes(item)
      ? list.filter((m) => m !== item)
      : [...list, item];
    onUpdate({ [field]: next } as Partial<ModelCapabilityInfo>);
  };
  return (
    <div className="space-y-3 pt-1 border-t border-dashed border-border mt-2">
      <CapabilityToggleGroup
        label={t("settings.inputModalities")}
        ids={ALL_INPUT_MODALITY_IDS}
        current={currentInput as InputModality[]}
        availableIds={available?.input}
        busy={busy}
        labelFor={(id) =>
          t(MODALITY_LABEL_KEYS[`in:${id}`] ?? `in:${id}`, {
            defaultValue: id,
          })
        }
        onToggle={(id) => toggle(currentInput as InputModality[], id, "input")}
      />
      <CapabilityToggleGroup
        label={t("settings.outputModalities")}
        ids={ALL_OUTPUT_MODALITY_IDS}
        current={currentOutput as OutputModality[]}
        availableIds={available?.output}
        busy={busy}
        labelFor={(id) =>
          t(MODALITY_LABEL_KEYS[`out:${id}`] ?? `out:${id}`, {
            defaultValue: id,
          })
        }
        onToggle={(id) =>
          toggle(currentOutput as OutputModality[], id, "output")
        }
      />
      <CapabilityToggleGroup
        label={t("settings.featureTags")}
        ids={ALL_FEATURE_IDS}
        current={currentFeatures as ModelFeature[]}
        availableIds={available ? (available.features ?? []) : undefined}
        busy={busy}
        labelFor={(id) => t(FEATURE_LABEL_KEYS[id] ?? id, { defaultValue: id })}
        onToggle={(id) =>
          toggle(currentFeatures as ModelFeature[], id, "features")
        }
      />
      <ModelTokenLimits
        capability={effective}
        override={override}
        onUpdate={onUpdate}
      />
      <div className="space-y-1">
        <Label className="text-[11px] uppercase tracking-widest text-muted-foreground">
          {t("settings.pricing")}
        </Label>
        <div className="grid grid-cols-2 gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
              {t("settings.pricingInput")}:
            </span>
            <PriceInput
              label={t("settings.pricingInput")}
              placeholder={
                effective?.pricing?.inputPerMToken?.toString() ?? "$/M"
              }
              value={override?.pricing?.inputPerMToken}
              onChange={(value) =>
                onUpdate({ pricing: { inputPerMToken: value } })
              }
            />
          </div>
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 whitespace-nowrap text-[11px] text-muted-foreground">
              {t("settings.pricingOutput")}:
            </span>
            <PriceInput
              label={t("settings.pricingOutput")}
              placeholder={
                effective?.pricing?.outputPerMToken?.toString() ?? "$/M"
              }
              value={override?.pricing?.outputPerMToken}
              onChange={(value) =>
                onUpdate({ pricing: { outputPerMToken: value } })
              }
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function CapabilityToggleGroup<T extends string>({
  label,
  ids,
  current,
  availableIds,
  busy,
  labelFor,
  onToggle,
}: {
  label: string;
  ids: readonly T[];
  current: readonly T[];
  availableIds?: readonly T[];
  busy: boolean;
  labelFor: (id: T) => string;
  onToggle: (id: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="space-y-1">
      <Label className="text-[11px] uppercase tracking-widest text-muted-foreground">
        {label}
      </Label>
      <div className="flex flex-wrap gap-1">
        {ids.map((id) => {
          const active = current.includes(id);
          return (
            <button
              key={id}
              type="button"
              aria-pressed={active}
              disabled={
                busy || (availableIds ? !availableIds.includes(id) : false)
              }
              onClick={() => onToggle(id)}
              className={`px-2 py-0.5 text-[11px] rounded-(--radius-sm) border transition-colors ${
                active
                  ? "bg-primary/15 text-primary border-primary/30"
                  : "bg-muted/30 text-muted-foreground border-transparent hover:border-border"
              }`}
            >
              {active && (
                <Check aria-hidden="true" className="mr-1 inline h-3 w-3" />
              )}
              {labelFor(id)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function PriceInput({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value?: number;
  onChange: (value: number | undefined) => Promise<boolean> | void;
}) {
  const draft = useInputDraft(String(value ?? ""), (text) => {
    const parsed = text.trim() ? Number(text) : undefined;
    if (parsed !== undefined && (!Number.isFinite(parsed) || parsed < 0))
      return;
    return onChange(parsed);
  });
  return (
    <input
      type="number"
      min={0}
      step="0.01"
      aria-label={label}
      placeholder={placeholder}
      value={draft.value}
      onChange={(event) => draft.set(event.target.value)}
      onBlur={() => void draft.flush()}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      className="w-full bg-background border border-border px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-primary font-mono"
    />
  );
}
