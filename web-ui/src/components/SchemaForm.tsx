import type { Json } from "#kernel";
import { ChevronDown, ChevronUp, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SchemaNode } from "../../../web/messages.ts";
import { SettingRow } from "@/components/patterns.tsx";
import type { SchemaFormHandle, SchemaFormProps, SchemaReadResult } from "@/components/schema-form-types.ts";
import { Button, IconButton } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.tsx";
import { Slider } from "@/components/ui/slider.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { useApp } from "@/state/app.tsx";

type FieldRead = { ok: true; value: Json | undefined } | { ok: false; message: string };

type FieldDraft =
  | { kind: "const"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean }
  | { kind: "enum"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean; index: number }
  | { kind: "boolean"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean; value: boolean | null }
  | { kind: "number"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean; text: string }
  | { kind: "string"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean; text: string; isNull: boolean; imageRef: boolean; multiline: boolean }
  | { kind: "object"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean; fields: Record<string, FieldDraft> }
  | { kind: "array"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean; rows: { rowId: number; item: FieldDraft }[] }
  | { kind: "json"; hadInitial: boolean; touched: boolean; edited: boolean; initialNull: boolean; text: string };

const EMPTY_SENTINEL = "__covel_empty__";
let rowCounter = 1;
const nextRowId = () => rowCounter++;

function unwrap(raw: SchemaNode): { node: SchemaNode; type?: string; nullable: boolean } {
  if (Array.isArray(raw.type)) {
    return { node: raw, type: raw.type.find((item) => item !== "null"), nullable: raw.type.includes("null") };
  }
  const branches = raw.anyOf?.length ? raw.anyOf : raw.oneOf?.length ? raw.oneOf : undefined;
  if (branches?.length) {
    const nullable = branches.some((branch) => branch.type === "null");
    const nonNull = branches.filter((branch) => branch.type !== "null");
    if (nonNull.length === 1) {
      const inner = unwrap({ ...raw, ...nonNull[0]!, anyOf: undefined, oneOf: undefined });
      return { ...inner, nullable: nullable || inner.nullable };
    }
  }
  return { node: raw, type: typeof raw.type === "string" ? raw.type : undefined, nullable: false };
}

function defaultFor(raw: SchemaNode): Json {
  if (raw.default !== undefined) return structuredClone(raw.default);
  const { node, type } = unwrap(raw);
  if (node.const !== undefined) return structuredClone(node.const);
  if (node.enum?.length) return structuredClone(node.enum[0]!);
  if (type === "boolean") return false;
  if (type === "number" || type === "integer") return node.minimum ?? 0;
  if (type === "string") return "";
  if (type === "array") return [];
  if (type === "object" && node.properties) {
    const req = new Set(node.required ?? []);
    return Object.fromEntries(
      Object.entries(node.properties)
        .filter(([k, p]) => req.has(k) || p.default !== undefined)
        .map(([k, p]) => [k, defaultFor(p)]),
    );
  }
  return null;
}

const isImageRef = (v: unknown): v is { image: string } =>
  Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as { image?: unknown }).image === "string");

function buildFieldDraft(raw: SchemaNode, initial: Json | undefined, required: boolean, key = ""): FieldDraft {
  const { node: spec, type, nullable } = unwrap(raw);
  const current = initial !== undefined ? initial : spec.default;
  const hadInitial = initial !== undefined;
  const touched = hadInitial;
  const initialNull = current === null;

  if (spec.const !== undefined) return { kind: "const", hadInitial, touched, edited: false, initialNull };

  if (spec.enum?.length) {
    const allowEmpty = nullable || (!required && spec.default === undefined);
    const idx = spec.enum.findIndex((item) => JSON.stringify(item) === JSON.stringify(current));
    return { kind: "enum", hadInitial, touched, edited: false, initialNull, index: idx >= 0 ? idx : allowEmpty ? -1 : 0 };
  }

  if (type === "boolean") {
    const value = nullable ? (current === true ? true : current === false ? false : null) : current === true;
    return { kind: "boolean", hadInitial, touched, edited: false, initialNull, value };
  }

  if (type === "number" || type === "integer") {
    return { kind: "number", hadInitial, touched, edited: false, initialNull, text: typeof current === "number" ? String(current) : "" };
  }

  if (type === "string") {
    const imgRef = isImageRef(initial);
    const text = imgRef ? initial.image : typeof current === "string" ? current : "";
    const multiline = !imgRef && (key === "world" || key === "party" || key === "text" || key === "note" || (spec.maxLength ?? 0) >= 200 || text.includes("\n") || text.length > 100);
    return { kind: "string", hadInitial, touched, edited: false, initialNull, text, isNull: nullable && !imgRef && current === null, imageRef: imgRef, multiline };
  }

  if (type === "object" && spec.properties) {
    const obj = current && typeof current === "object" && !Array.isArray(current) ? (current as Record<string, Json>) : {};
    return { kind: "object", hadInitial, touched, edited: false, initialNull, fields: buildObjectFields(spec, obj) };
  }

  if (type === "array" && spec.items) {
    const items: Json[] = Array.isArray(current) ? structuredClone(current) : [];
    return {
      kind: "array",
      hadInitial,
      touched,
      edited: false,
      initialNull,
      rows: items.map((item) => ({ rowId: nextRowId(), item: buildFieldDraft(spec.items!, item, true) })),
    };
  }

  return { kind: "json", hadInitial, touched, edited: false, initialNull, text: current !== undefined ? JSON.stringify(current) : "" };
}

function buildObjectFields(spec: SchemaNode, values: Record<string, Json>): Record<string, FieldDraft> {
  const req = new Set(spec.required ?? []);
  const out: Record<string, FieldDraft> = {};
  for (const [key, prop] of Object.entries(spec.properties ?? {})) {
    out[key] = buildFieldDraft(prop, Object.hasOwn(values, key) ? values[key] : undefined, req.has(key), key);
  }
  return out;
}

function labelFor(labels: Record<string, string>, path: string, spec: SchemaNode, key: string): string {
  return labels[`settings.${path}`] ?? spec.title ?? key;
}

function readField(
  raw: SchemaNode,
  draft: FieldDraft,
  path: string,
  key: string,
  required: boolean,
  labels: Record<string, string>,
  invalidMsg: string,
): FieldRead {
  const { node: spec, type, nullable } = unwrap(raw);
  const label = labelFor(labels, path, spec, key);
  const bad = (): FieldRead => ({ ok: false, message: `${label}: ${invalidMsg}` });

  if (!required && !draft.touched) return { ok: true, value: undefined };

  switch (draft.kind) {
    case "const":
      return { ok: true, value: spec.const! };

    case "enum":
      if (nullable && !draft.edited && draft.initialNull) return { ok: true, value: null };
      return { ok: true, value: draft.index < 0 ? (nullable ? null : undefined) : spec.enum![draft.index]! };

    case "boolean":
      return { ok: true, value: nullable ? draft.value : Boolean(draft.value) };

    case "number": {
      const text = draft.text.trim();
      if (!text) return nullable ? { ok: true, value: null } : !required && spec.default === undefined ? { ok: true, value: undefined } : bad();
      const v = Number(text);
      if (
        !Number.isFinite(v) ||
        (type === "integer" && !Number.isInteger(v)) ||
        (spec.minimum !== undefined && v < spec.minimum) ||
        (spec.maximum !== undefined && v > spec.maximum) ||
        (spec.exclusiveMinimum !== undefined && v <= spec.exclusiveMinimum) ||
        (spec.exclusiveMaximum !== undefined && v >= spec.exclusiveMaximum)
      ) {
        return bad();
      }
      if (spec.multipleOf !== undefined && spec.multipleOf > 0) {
        const q = v / spec.multipleOf;
        if (!Number.isFinite(q) || Math.abs(q - Math.round(q)) > 1e-9) return bad();
      }
      return { ok: true, value: v };
    }

    case "string": {
      if (nullable && !draft.imageRef && draft.isNull) return { ok: true, value: null };
      const text = draft.text;
      // Preserve "" when clearing an existing optional string field that allows empty strings (e.g. bilingual world file refs).
      const keepEmptyExisting = draft.hadInitial && !draft.imageRef && (spec.minLength ?? 0) === 0;
      if (!text && !keepEmptyExisting && !nullable && !required && spec.default === undefined) return { ok: true, value: undefined };
      if ((spec.minLength !== undefined && text.length < spec.minLength) || (spec.maxLength !== undefined && text.length > spec.maxLength)) {
        return bad();
      }
      return { ok: true, value: draft.imageRef ? { image: text } : text };
    }

    case "object": {
      if (nullable && !draft.edited && draft.initialNull) return { ok: true, value: null };
      return readObjectFields(spec, draft.fields, path, labels, invalidMsg);
    }

    case "array": {
      if (nullable && !draft.edited && draft.initialNull) return { ok: true, value: null };
      const out: Json[] = [];
      for (let i = 0; i < draft.rows.length; i++) {
        const res = readField(spec.items!, draft.rows[i]!.item, path, `#${i + 1}`, true, labels, invalidMsg);
        if (!res.ok) return res;
        if (res.value !== undefined) out.push(res.value);
      }
      if (out.length === 0 && !required && (spec.minItems ?? 0) > 0) return { ok: true, value: undefined };
      if ((spec.minItems !== undefined && out.length < spec.minItems) || (spec.maxItems !== undefined && out.length > spec.maxItems)) {
        return bad();
      }
      return { ok: true, value: out };
    }

    case "json": {
      const text = draft.text.trim();
      if (!text) return { ok: true, value: nullable ? null : undefined };
      try {
        return { ok: true, value: JSON.parse(text) as Json };
      } catch {
        return bad();
      }
    }
  }
}

function readObjectFields(
  spec: SchemaNode,
  fields: Record<string, FieldDraft>,
  basePath: string,
  labels: Record<string, string>,
  invalidMsg: string,
): SchemaReadResult {
  const req = new Set(spec.required ?? []);
  const out: Record<string, Json> = {};
  for (const [key, prop] of Object.entries(spec.properties ?? {})) {
    const draft = fields[key];
    if (!draft) continue;
    const path = basePath ? `${basePath}.${key}` : key;
    const res = readField(prop, draft, path, key, req.has(key), labels, invalidMsg);
    if (!res.ok) return res;
    if (res.value !== undefined) out[key] = res.value;
  }
  return { ok: true, value: out };
}

/**
 * Shared JSON Schema form (used by Global Plugin Defaults, Per-Game Settings Sheet, and World Editor).
 * Preserves untouched nullable fields, propagates ancestor touches synchronously, and keeps live keyed array rows.
 */
export function SchemaForm({ schema, values, labels = {}, disabled = false, compact = false, onChange, formRef }: SchemaFormProps) {
  const { t } = useApp();
  const baseId = useId();
  const invalidMsg = t("invalid_input");

  const schemaKey = useMemo(() => JSON.stringify(schema), [schema]);
  const schemaRef = useRef(schema);
  const schemaKeyRef = useRef(schemaKey);
  const labelsRef = useRef(labels);
  const invalidRef = useRef(invalidMsg);
  const onChangeRef = useRef(onChange);
  labelsRef.current = labels;
  invalidRef.current = invalidMsg;
  onChangeRef.current = onChange;

  const draftRef = useRef<Record<string, FieldDraft> | null>(null);
  if (draftRef.current === null || schemaKeyRef.current !== schemaKey) {
    schemaRef.current = schema;
    schemaKeyRef.current = schemaKey;
    draftRef.current = buildObjectFields(schema, values);
  } else {
    schemaRef.current = schema;
  }
  const [, setTick] = useState(0);

  const readRoot = useCallback((): SchemaReadResult => {
    return readObjectFields(schemaRef.current, draftRef.current ?? {}, "", labelsRef.current, invalidRef.current);
  }, []);

  const commit = useCallback(() => {
    setTick((n) => n + 1);
    const cb = onChangeRef.current;
    if (!cb) return;
    const res = readRoot();
    if (res.ok) cb(res.value);
  }, [readRoot]);

  const reset = useCallback((next: Record<string, Json>) => {
    draftRef.current = buildObjectFields(schemaRef.current, next);
    setTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!formRef) return;
    const handle: SchemaFormHandle = { read: readRoot, reset };
    formRef.current = handle;
    return () => {
      formRef.current = null;
    };
  }, [formRef, readRoot, reset]);

  const fields = draftRef.current;

  function renderField(
    raw: SchemaNode,
    draft: FieldDraft,
    path: string,
    key: string,
    required: boolean,
    markAncestors: () => void,
    domPath = path,
  ) {
    const { node: spec, type, nullable } = unwrap(raw);
    const label = labelFor(labels, path, spec, key);
    const desc = labels[`settings.${path}.description`] ?? spec.description;
    const inputId = `${baseId}-${domPath.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

    const touchField = () => {
      draft.touched = true;
      draft.edited = true;
      markAncestors();
      commit();
    };
    const markSelfAndAncestors = () => {
      draft.touched = true;
      draft.edited = true;
      markAncestors();
    };

    if (draft.kind === "const") {
      return (
        <SettingRow
          key={key}
          compact={compact}
          label={label}
          description={desc}
          control={<span className="covel-tabular text-xs text-muted-foreground">{String(spec.const)}</span>}
        />
      );
    }

    if (draft.kind === "enum") {
      const allowEmpty = nullable || (!required && spec.default === undefined);
      const currentVal = draft.index < 0 ? EMPTY_SENTINEL : String(draft.index);
      return (
        <SettingRow
          key={key}
          compact={compact}
          label={label}
          description={desc}
          htmlFor={inputId}
          control={
            <Select
              value={currentVal}
              disabled={disabled}
              onValueChange={(val) => {
                draft.index = val === EMPTY_SENTINEL ? -1 : Number(val);
                touchField();
              }}
            >
              <SelectTrigger id={inputId} aria-label={label} className={compact ? "h-8 w-full text-xs sm:w-40" : "w-full sm:w-44"}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {allowEmpty ? <SelectItem value={EMPTY_SENTINEL}>-</SelectItem> : null}
                {(spec.enum ?? []).map((item, idx) => (
                  <SelectItem key={idx} value={String(idx)}>
                    {labels[`settings.${path}.${String(item)}`] ?? String(item)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      );
    }

    if (draft.kind === "boolean") {
      if (nullable) {
        const val = draft.value === true ? "true" : draft.value === false ? "false" : EMPTY_SENTINEL;
        return (
          <SettingRow
            key={key}
            compact={compact}
            label={label}
            description={desc}
            htmlFor={inputId}
            control={
              <Select
                value={val}
                disabled={disabled}
                onValueChange={(next) => {
                  draft.value = next === "true" ? true : next === "false" ? false : null;
                  touchField();
                }}
              >
                <SelectTrigger id={inputId} aria-label={label} className={compact ? "h-8 w-32 text-xs" : "w-36"}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={EMPTY_SENTINEL}>-</SelectItem>
                  <SelectItem value="true">{t("sound_on")}</SelectItem>
                  <SelectItem value="false">{t("sound_off")}</SelectItem>
                </SelectContent>
              </Select>
            }
          />
        );
      }
      return (
        <SettingRow
          key={key}
          compact={compact}
          label={label}
          description={desc}
          htmlFor={inputId}
          control={
            <Switch
              id={inputId}
              checked={Boolean(draft.value)}
              disabled={disabled}
              aria-label={label}
              onCheckedChange={(checked) => {
                draft.value = checked;
                touchField();
              }}
            />
          }
        />
      );
    }

    if (draft.kind === "number") {
      const isInt = type === "integer";
      const stepNum = spec.multipleOf !== undefined && spec.multipleOf > 0 ? spec.multipleOf : isInt ? 1 : 0.1;
      const step = spec.multipleOf !== undefined ? String(spec.multipleOf) : isInt ? "1" : "any";
      const useSlider = !nullable && spec.minimum !== undefined && spec.maximum !== undefined && spec.maximum > spec.minimum && spec.maximum - spec.minimum <= 1000;
      if (useSlider) {
        const parsed = Number(draft.text);
        const cur = Number.isFinite(parsed) ? Math.min(spec.maximum!, Math.max(spec.minimum!, parsed)) : spec.minimum!;
        return (
          <SettingRow
            key={key}
            compact={compact}
            label={label}
            description={desc}
            htmlFor={inputId}
            control={
              <div className={compact ? "flex w-full items-center gap-2 sm:w-48" : "flex w-full items-center gap-2.5 sm:w-56"}>
                <Slider
                  min={spec.minimum!}
                  max={spec.maximum!}
                  step={stepNum}
                  value={[cur]}
                  disabled={disabled}
                  aria-label={`${label} slider`}
                  onValueChange={(vals) => {
                    if (vals[0] === undefined) return;
                    draft.text = String(vals[0]);
                    touchField();
                  }}
                  className="flex-1"
                />
                <Input
                  id={inputId}
                  type="number"
                  className="covel-tabular h-7 w-16 shrink-0 px-1.5 text-center text-xs"
                  value={draft.text}
                  disabled={disabled}
                  min={spec.minimum}
                  max={spec.maximum}
                  step={step}
                  aria-label={label}
                  onChange={(e) => {
                    draft.text = e.target.value;
                    touchField();
                  }}
                />
              </div>
            }
          />
        );
      }
      return (
        <SettingRow
          key={key}
          compact={compact}
          label={label}
          description={desc}
          htmlFor={inputId}
          control={
            <Input
              id={inputId}
              type="number"
              className={compact ? "covel-tabular h-8 w-28 text-xs" : "covel-tabular w-32"}
              value={draft.text}
              disabled={disabled}
              min={spec.minimum}
              max={spec.maximum}
              step={step}
              aria-label={label}
              onChange={(e) => {
                draft.text = e.target.value;
                touchField();
              }}
            />
          }
        />
      );
    }

    if (draft.kind === "string") {
      const nullToggle = nullable && !draft.imageRef ? (
        <Button
          size="sm"
          variant={draft.isNull ? "primary" : "outline"}
          disabled={disabled}
          aria-pressed={draft.isNull}
          aria-label={t("field_unset", { names: label })}
          onClick={() => {
            draft.isNull = !draft.isNull;
            if (draft.isNull) draft.text = "";
            touchField();
          }}
        >
          -
        </Button>
      ) : null;

      if (draft.multiline) {
        return (
          <div key={key} className={compact ? "space-y-1 py-1.5" : "space-y-1.5 py-2"}>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={inputId} className="text-sm font-medium text-foreground">
                {label}
              </label>
              {nullToggle}
            </div>
            {desc ? <p className="text-xs text-muted-foreground">{desc}</p> : null}
            <Textarea
              id={inputId}
              autoGrow
              rows={4}
              value={draft.text}
              disabled={disabled}
              maxLength={spec.maxLength}
              placeholder={draft.isNull ? "-" : undefined}
              aria-label={label}
              onChange={(e) => {
                draft.isNull = false;
                draft.text = e.target.value;
                touchField();
              }}
            />
          </div>
        );
      }

      return (
        <SettingRow
          key={key}
          compact={compact}
          label={label}
          description={desc}
          htmlFor={inputId}
          control={
            <div className={compact ? "flex w-full items-center gap-1.5 sm:w-44" : "flex w-full items-center gap-1.5 sm:w-56"}>
              <Input
                id={inputId}
                type="text"
                className={compact ? "h-8 text-xs" : undefined}
                value={draft.text}
                disabled={disabled}
                maxLength={spec.maxLength}
                placeholder={draft.isNull ? "-" : undefined}
                aria-label={label}
                onChange={(e) => {
                  draft.isNull = false;
                  draft.text = e.target.value;
                  touchField();
                }}
              />
              {nullToggle}
            </div>
          }
        />
      );
    }

    if (draft.kind === "object" && spec.properties) {
      const req = new Set(spec.required ?? []);
      return (
        <fieldset key={key} className={compact ? "space-y-1.5 rounded-md border border-border bg-secondary/40 p-2" : "space-y-2 rounded-md border border-border bg-secondary/40 p-3"}>
          <legend className="px-1 text-xs font-semibold text-foreground">{label}</legend>
          {desc ? <p className="text-xs text-muted-foreground">{desc}</p> : null}
          <div className="divide-y divide-border/60">
            {Object.entries(spec.properties).map(([childKey, prop]) => {
              const childDraft = draft.fields[childKey];
              if (!childDraft) return null;
              return renderField(
                prop,
                childDraft,
                `${path}.${childKey}`,
                childKey,
                req.has(childKey),
                markSelfAndAncestors,
                `${domPath}.${childKey}`,
              );
            })}
          </div>
        </fieldset>
      );
    }

    if (draft.kind === "array" && spec.items) {
      const itemSpec = spec.items;
      const canAdd = spec.maxItems === undefined || draft.rows.length < spec.maxItems;
      const moveRow = (rowId: number, delta: -1 | 1) => {
        const pos = draft.rows.findIndex((r) => r.rowId === rowId);
        const nextPos = pos + delta;
        if (pos < 0 || nextPos < 0 || nextPos >= draft.rows.length) return;
        const [item] = draft.rows.splice(pos, 1);
        draft.rows.splice(nextPos, 0, item!);
        touchField();
      };
      return (
        <fieldset key={key} className={compact ? "space-y-2 rounded-md border border-border bg-secondary/40 p-2" : "space-y-2.5 rounded-md border border-border bg-secondary/40 p-3"}>
          <legend className="px-1 text-xs font-semibold text-foreground">{label}</legend>
          {desc ? <p className="text-xs text-muted-foreground">{desc}</p> : null}
          <div className="space-y-2">
            {draft.rows.map((row, idx) => (
              <div key={row.rowId} className="flex items-start gap-2 rounded-sm border border-border/70 bg-card/70 p-2.5">
                <div className="min-w-0 flex-1">
                  {renderField(itemSpec, row.item, path, `#${idx + 1}`, true, markSelfAndAncestors, `${domPath}.r${row.rowId}`)}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {draft.rows.length > 1 ? (
                    <>
                      <IconButton
                        variant="ghost"
                        size="icon-sm"
                        disabled={disabled || idx === 0}
                        aria-label={`${t("move_up")} #${idx + 1}`}
                        onClick={() => moveRow(row.rowId, -1)}
                      >
                        <ChevronUp className="text-muted-foreground" aria-hidden="true" />
                      </IconButton>
                      <IconButton
                        variant="ghost"
                        size="icon-sm"
                        disabled={disabled || idx === draft.rows.length - 1}
                        aria-label={`${t("move_down")} #${idx + 1}`}
                        onClick={() => moveRow(row.rowId, 1)}
                      >
                        <ChevronDown className="text-muted-foreground" aria-hidden="true" />
                      </IconButton>
                    </>
                  ) : null}
                  <IconButton
                    variant="ghost"
                    size="icon-sm"
                    disabled={disabled}
                    aria-label={`${t("delete")} #${idx + 1}`}
                    onClick={() => {
                      const pos = draft.rows.findIndex((r) => r.rowId === row.rowId);
                      if (pos < 0) return;
                      draft.rows.splice(pos, 1);
                      touchField();
                    }}
                  >
                    <Trash2 className="text-muted-foreground hover:text-destructive" aria-hidden="true" />
                  </IconButton>
                </div>
              </div>
            ))}
          </div>
          {canAdd ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={disabled}
              onClick={() => {
                draft.rows.push({ rowId: nextRowId(), item: buildFieldDraft(itemSpec, defaultFor(itemSpec), true) });
                touchField();
              }}
            >
              <Plus aria-hidden="true" />
              {t("add")}
            </Button>
          ) : null}
        </fieldset>
      );
    }

    return (
      <SettingRow
        key={key}
        compact={compact}
        label={label}
        description={desc}
        htmlFor={inputId}
        control={
          <Input
            id={inputId}
            type="text"
            className={compact ? "covel-tabular h-8 w-full text-xs sm:w-44" : "covel-tabular w-full sm:w-56"}
            value={draft.kind === "json" ? draft.text : ""}
            disabled={disabled}
            aria-label={label}
            onChange={(e) => {
              if (draft.kind === "json") {
                draft.text = e.target.value;
                touchField();
              }
            }}
          />
        }
      />
    );
  }

  const req = new Set(schema.required ?? []);
  const entries = Object.entries(schema.properties ?? {});

  return (
    <div data-slot="schema-form" data-compact={compact ? "true" : undefined} className="divide-y divide-border/60">
      {entries.map(([key, prop]) => {
        const draft = fields[key];
        if (!draft) return null;
        return renderField(prop, draft, key, key, req.has(key), () => {});
      })}
    </div>
  );
}
