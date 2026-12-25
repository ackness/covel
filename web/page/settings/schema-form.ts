import type { Json } from "#kernel";
import type { SchemaNode } from "../../messages.ts";
import { el } from "../dom.ts";
import { t } from "../start.ts";

export type SchemaFormResult = { ok: true; value: Record<string, Json> } | { ok: false; message: string };
export type SchemaFormHandle = { element: HTMLElement; read: () => SchemaFormResult; reset: (values?: Record<string, Json>) => void };
type FieldResult = { ok: true; value: Json | undefined } | { ok: false; message: string };

function unwrap(raw: SchemaNode): { node: SchemaNode; type?: string; nullable: boolean } {
  if (Array.isArray(raw.type)) return { node: raw, type: raw.type.find((item) => item !== "null"), nullable: raw.type.includes("null") };
  if (raw.anyOf?.length) {
    const nullable = raw.anyOf.some((branch) => branch.type === "null");
    const branches = raw.anyOf.filter((branch) => branch.type !== "null");
    if (branches.length === 1) {
      const inner = unwrap({ ...raw, ...branches[0]!, anyOf: undefined });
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
    return Object.fromEntries(Object.entries(node.properties).filter(([k, p]) => req.has(k) || p.default !== undefined).map(([k, p]) => [k, defaultFor(p)]));
  }
  return null;
}

const isImageRef = (v: unknown): v is { image: string } =>
  Boolean(v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as { image?: unknown }).image === "string");

/** Builds an accessible, reusable form from a JSON Schema object (shared by A1 plugin settings and G3 world editor). */
export function createSchemaForm(options: {
  schema: SchemaNode;
  values?: Record<string, Json>;
  labels?: Record<string, string>;
  labelPrefix?: string;
  onChange?: (values: Record<string, Json>) => void;
}): SchemaFormHandle {
  const labels = options.labels ?? {};
  const prefix = options.labelPrefix ?? "settings";
  const element = el("div", { className: "schema-fields" });
  let readRoot: () => SchemaFormResult = () => ({ ok: true, value: {} });
  const emitChange = () => {
    if (!options.onChange) return;
    const res = readRoot();
    if (res.ok) options.onChange(res.value);
  };

  function buildControl(
    raw: SchemaNode,
    path: string,
    key: string,
    initial: Json | undefined,
    required: boolean,
    onTouch?: () => void,
  ): { node: HTMLElement; read: () => FieldResult } {
    const { node: spec, type, nullable } = unwrap(raw);
    const label = labels[`${prefix}.${path}`] ?? spec.title ?? key;
    const desc = labels[`${prefix}.${path}.description`] ?? spec.description;
    const current = initial !== undefined ? initial : spec.default;
    let touched = initial !== undefined;
    let edited = false;
    const markTouched = () => {
      touched = true;
      edited = true;
      onTouch?.();
    };
    const touch = () => {
      markTouched();
      emitChange();
    };
    const row = (control: HTMLElement) =>
      el("div", { className: "settings-row schema-row" }, el("span", { className: "schema-label" }, label, desc && el("small", { textContent: desc })), control);
    const bad = (): FieldResult => ({ ok: false, message: `${label}: ${t("invalid_input")}` });

    if (spec.const !== undefined) return { node: row(el("small", { textContent: String(spec.const) })), read: () => ({ ok: true, value: !required && !touched ? undefined : spec.const! }) };

    if (spec.enum?.length) {
      const allowEmpty = nullable || (!required && spec.default === undefined);
      const idx = spec.enum.findIndex((item) => JSON.stringify(item) === JSON.stringify(current));
      const picked = idx >= 0 ? idx : allowEmpty ? -1 : 0;
      const select = el(
        "select", { ariaLabel: label, onchange: touch },
        ...(allowEmpty ? [el("option", { value: "", selected: picked < 0 }, "-")] : []),
        ...spec.enum.map((item, i) => el("option", { value: String(i), selected: i === picked }, labels[`${prefix}.${path}.${String(item)}`] ?? String(item))),
      );
      return {
        node: row(select),
        read: () => {
          if (!required && !touched) return { ok: true, value: undefined };
          if (nullable && !edited && current === null) return { ok: true, value: null };
          return { ok: true, value: select.value === "" ? (nullable ? null : undefined) : spec.enum![Number(select.value)]! };
        },
      };
    }

    if (type === "boolean") {
      if (nullable) {
        const initVal = current === true ? "true" : current === false ? "false" : "";
        const select = el(
          "select", { value: initVal, ariaLabel: label, onchange: touch },
          el("option", { value: "", selected: initVal === "" }, "-"),
          el("option", { value: "true", selected: initVal === "true" }, t("sound_on")),
          el("option", { value: "false", selected: initVal === "false" }, t("sound_off")),
        );
        return {
          node: row(select),
          read: () => (!required && !touched ? { ok: true, value: undefined } : { ok: true, value: select.value === "" ? null : select.value === "true" }),
        };
      }
      const input = el("input", { type: "checkbox", role: "switch", checked: current === true, ariaLabel: label, onchange: touch });
      return {
        node: el("label", { className: "option" }, el("span", {}, label, desc && el("small", { textContent: desc })), input),
        read: () => (!required && !touched ? { ok: true, value: undefined } : { ok: true, value: input.checked }),
      };
    }

    if (type === "number" || type === "integer") {
      const isInt = type === "integer";
      const input = el("input", {
        type: "number", value: typeof current === "number" ? String(current) : "",
        step: spec.multipleOf !== undefined ? String(spec.multipleOf) : isInt ? "1" : "any", ariaLabel: label, oninput: touch,
      });
      if (spec.minimum !== undefined) input.min = String(spec.minimum);
      if (spec.maximum !== undefined) input.max = String(spec.maximum);
      return {
        node: row(input),
        read: () => {
          if (!required && !touched) return { ok: true, value: undefined };
          const text = input.value.trim();
          if (!text) return nullable ? { ok: true, value: null } : !required && spec.default === undefined ? { ok: true, value: undefined } : bad();
          const v = Number(text);
          if (
            !Number.isFinite(v) || (isInt && !Number.isInteger(v)) ||
            (spec.minimum !== undefined && v < spec.minimum) || (spec.maximum !== undefined && v > spec.maximum) ||
            (spec.exclusiveMinimum !== undefined && v <= spec.exclusiveMinimum) || (spec.exclusiveMaximum !== undefined && v >= spec.exclusiveMaximum)
          ) return bad();
          return { ok: true, value: v };
        },
      };
    }

    if (type === "string") {
      const imageRef = isImageRef(initial);
      const val = imageRef ? initial.image : typeof current === "string" ? current : "";
      const multiline = !imageRef && (key === "world" || key === "party" || key === "text" || val.includes("\n") || val.length > 100);
      let isNull = nullable && !imageRef && current === null;
      let nullBtn: HTMLButtonElement | undefined;
      const syncNull = () => {
        if (!nullBtn) return;
        nullBtn.ariaPressed = String(isNull);
        input.placeholder = isNull ? "-" : "";
      };
      const onTextInput = () => { isNull = false; syncNull(); touch(); };
      const input = multiline
        ? el("textarea", { rows: 4, value: val, ariaLabel: label, oninput: onTextInput })
        : el("input", { type: "text", value: val, ariaLabel: label, oninput: onTextInput });
      if (spec.maxLength !== undefined) input.maxLength = spec.maxLength;
      if (nullable && !imageRef) {
        nullBtn = el("button", {
          type: "button",
          textContent: "-",
          ariaLabel: `${label}: null`,
          ariaPressed: String(isNull),
          onclick: () => {
            isNull = !isNull;
            if (isNull) input.value = "";
            syncNull();
            touch();
          },
        });
        syncNull();
      }
      const control = nullBtn ? el("div", { className: "provider-row" }, input, nullBtn) : input;
      return {
        node: multiline ? el("label", { className: "author-field" }, el("span", { textContent: label }), desc && el("small", { textContent: desc }), control) : row(control),
        read: () => {
          if (!required && !touched) return { ok: true, value: undefined };
          if (nullable && !imageRef && isNull) return { ok: true, value: null };
          const text = input.value;
          if (!text && !nullable && !required && spec.default === undefined) return { ok: true, value: undefined };
          if ((spec.minLength !== undefined && text.length < spec.minLength) || (spec.maxLength !== undefined && text.length > spec.maxLength)) return bad();
          return { ok: true, value: imageRef ? { image: text } : text };
        },
      };
    }

    if (type === "object" && spec.properties) {
      const obj = buildObject(spec, path, current && typeof current === "object" && !Array.isArray(current) ? (current as Record<string, Json>) : {}, markTouched);
      const group = el("fieldset", { className: "schema-group" }, el("legend", { textContent: label }), desc && el("small", { textContent: desc }), obj.node);
      return {
        node: group,
        read: () => {
          if (!required && !touched) return { ok: true, value: undefined };
          if (nullable && !edited && current === null) return { ok: true, value: null };
          return obj.read();
        },
      };
    }

    if (type === "array" && spec.items) {
      const itemSpec = spec.items;
      const initialItems: Json[] = Array.isArray(current) ? structuredClone(current) : [];
      const list = el("div", { className: "schema-fields" });
      type Row = { el: HTMLElement; node: HTMLElement; read: () => FieldResult };
      const rows: Row[] = [];
      const renumber = () => {
        rows.forEach((r, idx) => {
          const first = r.node.children?.[0];
          if (r.node.tagName === "FIELDSET" && first?.tagName === "LEGEND") first.textContent = `#${idx + 1}`;
        });
      };
      const appendRow = (item: Json) => {
        const built = buildControl(itemSpec, path, `#${rows.length + 1}`, item, true, markTouched);
        const rowItem: Row = { el: null as unknown as HTMLElement, node: built.node, read: built.read };
        const removeBtn = el("button", {
          type: "button",
          className: "problem",
          textContent: t("delete"),
          onclick: () => {
            const idx = rows.indexOf(rowItem);
            if (idx < 0) return;
            rows.splice(idx, 1);
            if (typeof rowItem.el.remove === "function") rowItem.el.remove();
            else list.removeChild(rowItem.el);
            renumber();
            touch();
          },
        });
        rowItem.el = el("div", { className: "provider-row" }, built.node, removeBtn);
        rows.push(rowItem);
        list.append(rowItem.el);
      };
      for (const item of initialItems) appendRow(item);
      const add = el("button", {
        type: "button",
        textContent: t("add"),
        onclick: () => {
          appendRow(defaultFor(itemSpec));
          touch();
        },
      });
      return {
        node: el("fieldset", { className: "schema-group" }, el("legend", { textContent: label }), desc && el("small", { textContent: desc }), list, add),
        read: () => {
          if (!required && !touched) return { ok: true, value: undefined };
          if (nullable && !edited && current === null) return { ok: true, value: null };
          const out: Json[] = [];
          for (const rowItem of rows) {
            const res = rowItem.read();
            if (!res.ok) return res;
            if (res.value !== undefined) out.push(res.value);
          }
          if (out.length === 0 && !required && (spec.minItems ?? 0) > 0) return { ok: true, value: undefined };
          return { ok: true, value: out };
        },
      };
    }

    const input = el("input", { type: "text", value: current !== undefined ? JSON.stringify(current) : "", ariaLabel: label, oninput: touch });
    return {
      node: row(input),
      read: () => {
        if (!required && !touched) return { ok: true, value: undefined };
        const text = input.value.trim();
        if (!text) return { ok: true, value: nullable ? null : undefined };
        try { return { ok: true, value: JSON.parse(text) as Json }; } catch { return bad(); }
      },
    };
  }

  function buildObject(
    spec: SchemaNode,
    basePath: string,
    values: Record<string, Json>,
    onTouch?: () => void,
  ): { node: HTMLElement; read: () => SchemaFormResult } {
    const req = new Set(spec.required ?? []);
    const entries = Object.entries(spec.properties ?? {}).map(([key, prop]) =>
      [key, buildControl(prop, basePath ? `${basePath}.${key}` : key, key, Object.hasOwn(values, key) ? values[key] : undefined, req.has(key), onTouch)] as const,
    );
    return {
      node: el("div", { className: "schema-fields" }, ...entries.map(([, built]) => built.node)),
      read: () => {
        const out: Record<string, Json> = {};
        for (const [key, built] of entries) { const res = built.read(); if (!res.ok) return res; if (res.value !== undefined) out[key] = res.value; }
        return { ok: true, value: out };
      },
    };
  }

  function render(values: Record<string, Json>) {
    const built = buildObject(options.schema, "", values);
    readRoot = built.read;
    element.replaceChildren(built.node);
  }
  render(options.values ?? {});
  return { element, read: () => readRoot(), reset: (values = {}) => render(values) };
}
