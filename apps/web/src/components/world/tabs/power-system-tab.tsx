import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Label } from "@/components/ui/label.js";
import {
  text,
  inputCls,
  textareaCls,
  selectCls,
  type TabProps,
} from "../editor-helpers.js";
import type {
  WorldPowerSystem,
  PowerSystemType,
  PowerTier,
} from "@covel/shared";
import { fieldProblems } from "./field-problems.js";

const POWER_TYPES: PowerSystemType[] = [
  "magic",
  "technology",
  "cultivation",
  "psychic",
  "hybrid",
  "other",
];

export function PowerSystemTab({
  dimensions,
  onChange,
  t,
  problems,
}: TabProps) {
  const ps: WorldPowerSystem = dimensions.powerSystem ?? {
    name: "",
    type: "magic",
    description: "",
    rules: [],
  };
  const problem = fieldProblems(problems, "powerSystem");
  const [rankDrafts, setRankDrafts] = useState<Record<number, string>>({});

  function setPs(next: WorldPowerSystem) {
    onChange({ ...dimensions, powerSystem: next });
  }

  function addRule() {
    setPs({ ...ps, rules: [...ps.rules, ""] });
  }

  function removeRule(index: number) {
    setPs({ ...ps, rules: ps.rules.filter((_, i) => i !== index) });
  }

  function updateRule(index: number, value: string) {
    setPs({ ...ps, rules: ps.rules.map((r, i) => (i === index ? value : r)) });
  }

  function addTier() {
    setRankDrafts({});
    const tiers: PowerTier[] = [
      ...(ps.tiers ?? []),
      { name: "", rank: (ps.tiers?.length ?? 0) + 1 },
    ];
    setPs({ ...ps, tiers });
  }

  function removeTier(index: number) {
    setRankDrafts({});
    setPs({ ...ps, tiers: (ps.tiers ?? []).filter((_, i) => i !== index) });
  }

  function updateTier(index: number, patch: Partial<PowerTier>) {
    const tiers = (ps.tiers ?? []).map((tier, i) =>
      i === index ? { ...tier, ...patch } : tier,
    );
    setPs({ ...ps, tiers });
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="world-power-system-name">{t("world.name")}</Label>
          <input
            id="world-power-system-name"
            className={inputCls}
            value={text(ps.name)}
            {...problem.inputProps("name")}
            onChange={(e) => setPs({ ...ps, name: e.target.value })}
          />
          {problem.at("name")}
        </div>
        <div className="space-y-1">
          <Label htmlFor="world-power-system-type">
            {t("world.powerType")}
          </Label>
          <select
            id="world-power-system-type"
            className={`${selectCls} w-full`}
            value={ps.type}
            {...problem.inputProps("type")}
            onChange={(e) =>
              setPs({ ...ps, type: e.target.value as PowerSystemType })
            }
          >
            {POWER_TYPES.map((pt) => (
              <option key={pt} value={pt}>
                {t(
                  `world.powerType${pt.charAt(0).toUpperCase()}${pt.slice(1)}`,
                )}
              </option>
            ))}
          </select>
          {problem.at("type")}
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="world-power-system-description">
          {t("world.description")}
        </Label>
        <textarea
          id="world-power-system-description"
          className={textareaCls}
          value={text(ps.description)}
          {...problem.inputProps("description")}
          onChange={(e) => setPs({ ...ps, description: e.target.value })}
        />
        {problem.at("description")}
      </div>

      {/* Rules */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("world.rules")}</Label>
          <Button variant="outline" size="sm" onClick={addRule}>
            <Plus className="mr-1 h-4 w-4" />
            {t("world.addRule")}
          </Button>
        </div>
        {problem.at("rules")}
        {ps.rules.map((rule, ri) => {
          const ruleLabel = `${t("world.rules")} ${ri + 1}`;
          return (
            <div key={ri} className="flex items-center gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <input
                  aria-label={ruleLabel}
                  className={inputCls}
                  value={text(rule)}
                  {...problem.inputProps(`rules.${ri}`)}
                  onChange={(e) => updateRule(ri, e.target.value)}
                />
                {problem.at(`rules.${ri}`)}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("world.removeItem", "Remove {{name}}", {
                  name: text(rule).trim() || ruleLabel,
                })}
                onClick={() => removeRule(ri)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>

      {/* Tiers */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("world.tiers")}</Label>
          <Button variant="outline" size="sm" onClick={addTier}>
            <Plus className="mr-1 h-4 w-4" />
            {t("world.addTier")}
          </Button>
        </div>
        {problem.at("tiers")}
        {(ps.tiers ?? []).map((tier, ti) => {
          const tierLabel = text(tier.name) || `${t("world.tiers")} ${ti + 1}`;
          const rankValue = rankDrafts[ti] ?? String(tier.rank);
          return (
            <div key={ti} className="flex items-start gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_6rem]">
                <input
                  aria-label={`${t("world.name")} ${ti + 1}`}
                  className={inputCls}
                  placeholder={t("world.name")}
                  value={text(tier.name)}
                  {...problem.inputProps(`tiers.${ti}.name`)}
                  onChange={(e) => updateTier(ti, { name: e.target.value })}
                />
                <input
                  aria-label={`${t("world.rank")} ${ti + 1}`}
                  className="w-full border border-border bg-background px-3 py-2 text-sm"
                  type="number"
                  placeholder={t("world.rank")}
                  value={rankValue}
                  {...problem.inputProps(`tiers.${ti}.rank`)}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setRankDrafts((prev) => ({ ...prev, [ti]: raw }));
                    const parsed = Number(raw);
                    if (raw.trim() !== "" && Number.isFinite(parsed)) {
                      updateTier(ti, { rank: parsed });
                    }
                  }}
                />
                {problem.at(`tiers.${ti}.name`, t("world.name"))}
                {problem.at(`tiers.${ti}.rank`, t("world.rank"))}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("world.removeItem", "Remove {{name}}", {
                  name: tierLabel,
                })}
                onClick={() => removeTier(ti)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>
      {problem.rest()}
    </div>
  );
}
