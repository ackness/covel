import { useState } from "react";
import { SearchField } from "@/components/SearchField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Alert } from "@/components/ui/alert.tsx";
import { SelectGroup, SelectItem, SelectLabel } from "@/components/ui/select.tsx";
import { providerPlanFor, PROVIDER_PRESETS } from "@/lib/model-presets.ts";
import { useApp } from "@/state/app.tsx";

const groups = Object.groupBy(PROVIDER_PRESETS, (p) => p.category);

export function ProviderPresetGroups() {
  const { t } = useApp();
  return (["subscription", "cloud", "local"] as const).map((category) => (
    <SelectGroup key={category}>
      <SelectLabel>{t(`provider_preset_${category}`)}</SelectLabel>
      {groups[category]?.map((p) => <SelectItem key={p.id} value={p.id} className="text-xs">{p.label}</SelectItem>)}
    </SelectGroup>
  ));
}

export function ProviderPlanNotice({ url }: { url: string }) {
  const { t } = useApp();
  const key = providerPlanFor(url)?.noticeKey;
  return key ? <Alert variant="warning">{t(key)}</Alert> : null;
}

export function ModelSuggestions({ examples, list, selected, disabled, onPick }: {
  examples: readonly string[];
  list?: { models: string[]; truncated?: boolean };
  selected: string;
  disabled?: boolean;
  onPick: (id: string) => void;
}) {
  const { t } = useApp();
  const [query, setQuery] = useState("");
  const available = list?.models ?? [];
  const searchable = available.length > 12;
  const term = searchable ? query.trim().toLowerCase() : "";
  const matches = term ? available.filter((id) => id.toLowerCase().includes(term)) : available.filter((id) => !examples.includes(id));
  const choice = (id: string) => (
    <Button key={id} size="xs" className="h-auto min-h-7 max-w-full wrap-anywhere whitespace-normal"
      variant={selected === id ? "primary" : "outline"} aria-pressed={selected === id}
      disabled={disabled} onClick={() => onPick(id)}>
      {id}
    </Button>
  );
  if (!list && !examples.length) return null;
  return (
    <div className="space-y-1.5">
      {!term && examples.length > 0 && (
        <div className="flex max-h-32 flex-wrap items-center gap-1 overflow-y-auto">
          <span className="text-[11px] text-muted-foreground">{t("model_examples")}</span>
          {examples.map(choice)}
        </div>
      )}
      {list && <p role="status" className="covel-tabular text-xs text-muted-foreground">
        {t("models_found", { count: list.truncated ? `${available.length}+` : available.length })}
      </p>}
      {searchable && <SearchField size="sm" value={query} onValueChange={setQuery} disabled={disabled}
        placeholder={t("search_models")} aria-label={t("search_models")} clearLabel={t("clear")} />}
      {term && !matches.length && <span className="text-xs text-muted-foreground">{t("not_found")}</span>}
      {matches.length > 0 && <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">{matches.map(choice)}</div>}
    </div>
  );
}
