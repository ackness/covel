import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Label } from "@/components/ui/label.js";
import {
  text,
  inputCls,
  textareaCls,
  type TabProps,
} from "../editor-helpers.js";
import type { WorldEconomy, WorldCurrency } from "@covel/shared";
import { fieldProblems } from "./field-problems.js";

export function EconomyTab({ dimensions, onChange, t, problems }: TabProps) {
  const eco: WorldEconomy = dimensions.economy ?? { currencies: [] };
  const problem = fieldProblems(problems, "economy");

  function setEco(next: WorldEconomy) {
    onChange({ ...dimensions, economy: next });
  }

  function updateCurrency(index: number, patch: Partial<WorldCurrency>) {
    const currencies = eco.currencies.map((c, i) =>
      i === index ? { ...c, ...patch } : c,
    );
    setEco({ ...eco, currencies });
  }

  function addCurrency() {
    setEco({
      ...eco,
      currencies: [
        ...eco.currencies,
        { name: "", symbol: "", description: "" },
      ],
    });
  }

  function removeCurrency(index: number) {
    setEco({
      ...eco,
      currencies: eco.currencies.filter((_, i) => i !== index),
    });
  }

  function addResource() {
    setEco({ ...eco, resources: [...(eco.resources ?? []), ""] });
  }

  function removeResource(index: number) {
    setEco({
      ...eco,
      resources: (eco.resources ?? []).filter((_, i) => i !== index),
    });
  }

  function updateResource(index: number, value: string) {
    setEco({
      ...eco,
      resources: (eco.resources ?? []).map((r, i) => (i === index ? value : r)),
    });
  }

  return (
    <div className="space-y-6">
      {/* Currencies */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("world.currencies")}</Label>
          <Button variant="outline" size="sm" onClick={addCurrency}>
            <Plus className="mr-1 h-4 w-4" />
            {t("world.addCurrency")}
          </Button>
        </div>
        {problem.at("currencies")}
        {eco.currencies.map((cur, ci) => {
          const curTitle =
            text(cur.name) || t("world.unnamedCurrency", { number: ci + 1 });
          return (
            <div key={ci} className="border border-border p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">{curTitle}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("world.removeItem", "Remove {{name}}", {
                    name: curTitle,
                  })}
                  onClick={() => removeCurrency(ci)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor={`world-currency-${ci}-name`}>
                    {t("world.name")}
                  </Label>
                  <input
                    id={`world-currency-${ci}-name`}
                    className={inputCls}
                    value={text(cur.name)}
                    {...problem.inputProps(`currencies.${ci}.name`)}
                    onChange={(e) =>
                      updateCurrency(ci, { name: e.target.value })
                    }
                  />
                  {problem.at(`currencies.${ci}.name`)}
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`world-currency-${ci}-symbol`}>
                    {t("world.symbol")}
                  </Label>
                  <input
                    id={`world-currency-${ci}-symbol`}
                    className={inputCls}
                    value={cur.symbol ?? ""}
                    {...problem.inputProps(`currencies.${ci}.symbol`)}
                    onChange={(e) =>
                      updateCurrency(ci, { symbol: e.target.value })
                    }
                  />
                  {problem.at(`currencies.${ci}.symbol`)}
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`world-currency-${ci}-description`}>
                    {t("world.description")}
                  </Label>
                  <input
                    id={`world-currency-${ci}-description`}
                    className={inputCls}
                    value={text(cur.description)}
                    {...problem.inputProps(`currencies.${ci}.description`)}
                    onChange={(e) =>
                      updateCurrency(ci, { description: e.target.value })
                    }
                  />
                  {problem.at(`currencies.${ci}.description`)}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Resources */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>{t("world.resources")}</Label>
          <Button variant="outline" size="sm" onClick={addResource}>
            <Plus className="mr-1 h-4 w-4" />
            {t("world.addResource")}
          </Button>
        </div>
        {problem.at("resources")}
        {(eco.resources ?? []).map((res, ri) => {
          const resLabel =
            text(res).trim() || t("world.numberedResource", { number: ri + 1 });
          return (
            <div key={ri} className="flex items-center gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <input
                  aria-label={t("world.numberedResource", { number: ri + 1 })}
                  className={inputCls}
                  value={text(res)}
                  {...problem.inputProps(`resources.${ri}`)}
                  onChange={(e) => updateResource(ri, e.target.value)}
                />
                {problem.at(`resources.${ri}`)}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("world.removeItem", "Remove {{name}}", {
                  name: resLabel,
                })}
                onClick={() => removeResource(ri)}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>

      {/* Trade Notes */}
      <div className="space-y-1">
        <Label htmlFor="world-economy-trade-notes">
          {t("world.tradeNotes")}
        </Label>
        <textarea
          id="world-economy-trade-notes"
          className={textareaCls}
          value={text(eco.tradeNotes)}
          {...problem.inputProps("tradeNotes")}
          onChange={(e) => setEco({ ...eco, tradeNotes: e.target.value })}
        />
        {problem.at("tradeNotes")}
      </div>
      {problem.rest()}
    </div>
  );
}
