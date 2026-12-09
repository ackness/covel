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
import type { WorldFaction, FactionType, InfluenceLevel } from "@covel/shared";
import { fieldProblems } from "./field-problems.js";

const FACTION_TYPES: FactionType[] = [
  "political",
  "guild",
  "corporate",
  "religious",
  "criminal",
  "military",
  "other",
];

const INFLUENCE_LEVELS: InfluenceLevel[] = ["major", "minor"];

let factionCounter = 0;

export function FactionsTab({ dimensions, onChange, t, problems }: TabProps) {
  const factions: WorldFaction[] = [...(dimensions.factions ?? [])];
  const problem = fieldProblems(problems, "factions");

  function setFactions(next: WorldFaction[]) {
    onChange({ ...dimensions, factions: next });
  }

  function updateFaction(index: number, patch: Partial<WorldFaction>) {
    setFactions(factions.map((f, i) => (i === index ? { ...f, ...patch } : f)));
  }

  function addFaction() {
    factionCounter += 1;
    setFactions([
      ...factions,
      {
        id: `faction-${Date.now()}-${factionCounter}`,
        name: "",
        description: "",
        type: "other",
        influence: "minor",
      },
    ]);
  }

  function removeFaction(index: number) {
    setFactions(factions.filter((_, i) => i !== index));
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <Label>{t("world.factions")}</Label>
        <Button variant="outline" size="sm" onClick={addFaction}>
          <Plus className="mr-1 h-4 w-4" />
          {t("world.addFaction")}
        </Button>
      </div>

      {factions.map((faction, fi) => {
        const factionTitle =
          text(faction.name) || t("world.unnamedFaction", { number: fi + 1 });
        return (
          <div key={faction.id} className="border border-border p-4 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">{factionTitle}</span>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("world.removeItem", "Remove {{name}}", {
                  name: factionTitle,
                })}
                onClick={() => removeFaction(fi)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`world-faction-${fi}-name`}>
                  {t("world.name")}
                </Label>
                <input
                  id={`world-faction-${fi}-name`}
                  className={inputCls}
                  value={text(faction.name)}
                  {...problem.inputProps(`${fi}.name`)}
                  onChange={(e) => updateFaction(fi, { name: e.target.value })}
                />
                {problem.at(`${fi}.name`)}
              </div>
              <div className="space-y-1">
                <Label htmlFor={`world-faction-${fi}-type`}>
                  {t("world.factionType")}
                </Label>
                <select
                  id={`world-faction-${fi}-type`}
                  className={`${selectCls} w-full`}
                  value={faction.type}
                  {...problem.inputProps(`${fi}.type`)}
                  onChange={(e) =>
                    updateFaction(fi, { type: e.target.value as FactionType })
                  }
                >
                  {FACTION_TYPES.map((ft) => (
                    <option key={ft} value={ft}>
                      {t(
                        `world.factionType${ft.charAt(0).toUpperCase()}${ft.slice(1)}`,
                      )}
                    </option>
                  ))}
                </select>
                {problem.at(`${fi}.type`)}
              </div>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`world-faction-${fi}-description`}>
                {t("world.description")}
              </Label>
              <textarea
                id={`world-faction-${fi}-description`}
                className={textareaCls}
                value={text(faction.description)}
                {...problem.inputProps(`${fi}.description`)}
                onChange={(e) =>
                  updateFaction(fi, { description: e.target.value })
                }
              />
              {problem.at(`${fi}.description`)}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={`world-faction-${fi}-influence`}>
                  {t("world.influence")}
                </Label>
                <select
                  id={`world-faction-${fi}-influence`}
                  className={`${selectCls} w-full`}
                  value={faction.influence}
                  {...problem.inputProps(`${fi}.influence`)}
                  onChange={(e) =>
                    updateFaction(fi, {
                      influence: e.target.value as InfluenceLevel,
                    })
                  }
                >
                  {INFLUENCE_LEVELS.map((il) => (
                    <option key={il} value={il}>
                      {t(
                        `world.influence${il.charAt(0).toUpperCase()}${il.slice(1)}`,
                      )}
                    </option>
                  ))}
                </select>
                {problem.at(`${fi}.influence`)}
              </div>
              <div className="space-y-1">
                <Label htmlFor={`world-faction-${fi}-leader`}>
                  {t("world.leader")}
                </Label>
                <input
                  id={`world-faction-${fi}-leader`}
                  className={inputCls}
                  value={text(faction.leader)}
                  {...problem.inputProps(`${fi}.leader`)}
                  onChange={(e) =>
                    updateFaction(fi, { leader: e.target.value })
                  }
                />
                {problem.at(`${fi}.leader`)}
              </div>
              <div className="space-y-1">
                <Label htmlFor={`world-faction-${fi}-headquarters`}>
                  {t("world.headquarters")}
                </Label>
                <input
                  id={`world-faction-${fi}-headquarters`}
                  className={inputCls}
                  value={text(faction.headquarters)}
                  {...problem.inputProps(`${fi}.headquarters`)}
                  onChange={(e) =>
                    updateFaction(fi, { headquarters: e.target.value })
                  }
                />
                {problem.at(`${fi}.headquarters`)}
              </div>
            </div>
          </div>
        );
      })}
      {problem.rest()}
    </div>
  );
}
