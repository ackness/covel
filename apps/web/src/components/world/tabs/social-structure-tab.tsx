import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Label } from "@/components/ui/label.js";
import {
  text,
  inputCls,
  textareaCls,
  type TabProps,
} from "../editor-helpers.js";
import type {
  WorldSocialStructure,
  SocialClass,
  WorldRace,
} from "@covel/shared";
import { fieldProblems } from "./field-problems.js";

export function SocialStructureTab({
  dimensions,
  onChange,
  t,
  problems,
}: TabProps) {
  const ss: WorldSocialStructure = dimensions.socialStructure ?? {};
  const problem = fieldProblems(problems, "socialStructure");

  function setSs(next: WorldSocialStructure) {
    onChange({ ...dimensions, socialStructure: next });
  }

  // Classes
  function addClass() {
    setSs({
      ...ss,
      classes: [...(ss.classes ?? []), { name: "", description: "" }],
    });
  }

  function removeClass(index: number) {
    setSs({
      ...ss,
      classes: (ss.classes ?? []).filter((_, i) => i !== index),
    });
  }

  function updateClass(index: number, patch: Partial<SocialClass>) {
    setSs({
      ...ss,
      classes: (ss.classes ?? []).map((c, i) =>
        i === index ? { ...c, ...patch } : c,
      ),
    });
  }

  // Races
  function addRace() {
    setSs({
      ...ss,
      races: [...(ss.races ?? []), { name: "", description: "" }],
    });
  }

  function removeRace(index: number) {
    setSs({
      ...ss,
      races: (ss.races ?? []).filter((_, i) => i !== index),
    });
  }

  function updateRace(index: number, patch: Partial<WorldRace>) {
    setSs({
      ...ss,
      races: (ss.races ?? []).map((r, i) =>
        i === index ? { ...r, ...patch } : r,
      ),
    });
  }

  return (
    <div className="space-y-6">
      {/* Classes */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("world.classes")}</Label>
          <Button variant="outline" size="sm" onClick={addClass}>
            <Plus className="mr-1 h-4 w-4" />
            {t("world.addClass")}
          </Button>
        </div>
        {problem.at("classes")}
        {(ss.classes ?? []).map((cls, ci) => {
          const classLabel =
            text(cls.name) || `${t("world.classes")} ${ci + 1}`;
          return (
            <div key={ci} className="flex items-start gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_6rem]">
                <input
                  aria-label={`${t("world.name")} ${ci + 1}`}
                  className={inputCls}
                  placeholder={t("world.name")}
                  value={text(cls.name)}
                  {...problem.inputProps(`classes.${ci}.name`)}
                  onChange={(e) => updateClass(ci, { name: e.target.value })}
                />
                <input
                  aria-label={`${t("world.description")} ${ci + 1}`}
                  className={inputCls}
                  placeholder={t("world.description")}
                  value={text(cls.description)}
                  {...problem.inputProps(`classes.${ci}.description`)}
                  onChange={(e) =>
                    updateClass(ci, { description: e.target.value })
                  }
                />
                <input
                  aria-label={`${t("world.rank")} ${ci + 1}`}
                  className="w-full border border-border bg-background px-3 py-2 text-sm"
                  type="number"
                  placeholder={t("world.rank")}
                  value={cls.rank ?? ""}
                  {...problem.inputProps(`classes.${ci}.rank`)}
                  onChange={(e) =>
                    updateClass(ci, {
                      rank: e.target.value ? Number(e.target.value) : undefined,
                    })
                  }
                />
                {problem.at(`classes.${ci}.name`, t("world.name"))}
                {problem.at(
                  `classes.${ci}.description`,
                  t("world.description"),
                )}
                {problem.at(`classes.${ci}.rank`, t("world.rank"))}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("world.removeItem", "Remove {{name}}", {
                  name: classLabel,
                })}
                onClick={() => removeClass(ci)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>

      {/* Races */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("world.races")}</Label>
          <Button variant="outline" size="sm" onClick={addRace}>
            <Plus className="mr-1 h-4 w-4" />
            {t("world.addRace")}
          </Button>
        </div>
        {problem.at("races")}
        {(ss.races ?? []).map((race, ri) => {
          const raceLabel = text(race.name) || `${t("world.races")} ${ri + 1}`;
          return (
            <div key={ri} className="flex items-start gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  aria-label={`${t("world.name")} ${ri + 1}`}
                  className={inputCls}
                  placeholder={t("world.name")}
                  value={text(race.name)}
                  {...problem.inputProps(`races.${ri}.name`)}
                  onChange={(e) => updateRace(ri, { name: e.target.value })}
                />
                <input
                  aria-label={`${t("world.description")} ${ri + 1}`}
                  className={inputCls}
                  placeholder={t("world.description")}
                  value={text(race.description)}
                  {...problem.inputProps(`races.${ri}.description`)}
                  onChange={(e) =>
                    updateRace(ri, { description: e.target.value })
                  }
                />
                {problem.at(`races.${ri}.name`, t("world.name"))}
                {problem.at(`races.${ri}.description`, t("world.description"))}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("world.removeItem", "Remove {{name}}", {
                  name: raceLabel,
                })}
                onClick={() => removeRace(ri)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>

      {/* Notes */}
      <div className="space-y-1">
        <Label htmlFor="world-social-notes">{t("world.notes")}</Label>
        <textarea
          id="world-social-notes"
          className={textareaCls}
          value={text(ss.notes)}
          {...problem.inputProps("notes")}
          onChange={(e) => setSs({ ...ss, notes: e.target.value })}
        />
        {problem.at("notes")}
      </div>
      {problem.rest()}
    </div>
  );
}
