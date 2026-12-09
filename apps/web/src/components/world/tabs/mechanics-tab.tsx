import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Label } from "@/components/ui/label.js";
import {
  text,
  textareaCls,
  selectCls,
  inputCls,
  type TabProps,
} from "../editor-helpers.js";
import type {
  WorldMechanics,
  CombatStyle,
  DifficultyLevel,
} from "@covel/shared";
import { fieldProblems } from "./field-problems.js";

const COMBAT_STYLES: CombatStyle[] = [
  "turn-based",
  "real-time",
  "narrative",
  "none",
];

const COMBAT_KEYS: Record<CombatStyle, string> = {
  "turn-based": "combatTurnBased",
  "real-time": "combatRealTime",
  narrative: "combatNarrative",
  none: "combatNone",
};

const DIFFICULTIES: DifficultyLevel[] = ["easy", "normal", "hard", "adaptive"];

const DIFFICULTY_KEYS: Record<DifficultyLevel, string> = {
  easy: "difficultyEasy",
  normal: "difficultyNormal",
  hard: "difficultyHard",
  adaptive: "difficultyAdaptive",
};

export function MechanicsTab({ dimensions, onChange, t, problems }: TabProps) {
  const mech: WorldMechanics = dimensions.mechanics ?? {};
  const problem = fieldProblems(problems, "mechanics");

  function setMech(next: WorldMechanics) {
    onChange({ ...dimensions, mechanics: next });
  }

  function addCustomRule() {
    setMech({
      ...mech,
      customRules: [...(mech.customRules ?? []), ""],
    });
  }

  function removeCustomRule(index: number) {
    setMech({
      ...mech,
      customRules: (mech.customRules ?? []).filter((_, i) => i !== index),
    });
  }

  function updateCustomRule(index: number, value: string) {
    setMech({
      ...mech,
      customRules: (mech.customRules ?? []).map((r, i) =>
        i === index ? value : r,
      ),
    });
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="world-mechanics-combat-style">
            {t("world.combatStyle")}
          </Label>
          <select
            id="world-mechanics-combat-style"
            className={`${selectCls} w-full`}
            value={mech.combatStyle ?? "narrative"}
            {...problem.inputProps("combatStyle")}
            onChange={(e) =>
              setMech({ ...mech, combatStyle: e.target.value as CombatStyle })
            }
          >
            {COMBAT_STYLES.map((cs) => (
              <option key={cs} value={cs}>
                {t(`world.${COMBAT_KEYS[cs]}`)}
              </option>
            ))}
          </select>
          {problem.at("combatStyle")}
        </div>
        <div className="space-y-1">
          <Label htmlFor="world-mechanics-difficulty">
            {t("world.difficulty")}
          </Label>
          <select
            id="world-mechanics-difficulty"
            className={`${selectCls} w-full`}
            value={mech.difficulty ?? "normal"}
            {...problem.inputProps("difficulty")}
            onChange={(e) =>
              setMech({
                ...mech,
                difficulty: e.target.value as DifficultyLevel,
              })
            }
          >
            {DIFFICULTIES.map((d) => (
              <option key={d} value={d}>
                {t(`world.${DIFFICULTY_KEYS[d]}`)}
              </option>
            ))}
          </select>
          {problem.at("difficulty")}
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor="world-mechanics-skill-system">
          {t("world.skillSystem")}
        </Label>
        <textarea
          id="world-mechanics-skill-system"
          className={textareaCls}
          value={text(mech.skillSystem)}
          {...problem.inputProps("skillSystem")}
          onChange={(e) => setMech({ ...mech, skillSystem: e.target.value })}
        />
        {problem.at("skillSystem")}
      </div>

      {/* Custom Rules */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("world.customRules")}</Label>
          <Button variant="outline" size="sm" onClick={addCustomRule}>
            <Plus className="mr-1 h-4 w-4" />
            {t("world.addCustomRule")}
          </Button>
        </div>
        {problem.at("customRules")}
        {(mech.customRules ?? []).map((rule, ri) => {
          const ruleLabel = `${t("world.customRules")} ${ri + 1}`;
          return (
            <div key={ri} className="flex items-center gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <input
                  aria-label={ruleLabel}
                  className={inputCls}
                  value={text(rule)}
                  {...problem.inputProps(`customRules.${ri}`)}
                  onChange={(e) => updateCustomRule(ri, e.target.value)}
                />
                {problem.at(`customRules.${ri}`)}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("world.removeItem", "Remove {{name}}", {
                  name: text(rule).trim() || ruleLabel,
                })}
                onClick={() => removeCustomRule(ri)}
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
