/**
 * Renders a trial game's turns.md for human labelling: top States table,
 * quoted player/story text (so model text can never forge headings or labels),
 * unclipped ability outputs, log-backed records, problems, and 3-line labels.
 */
import type { Actor, Json, Library, StateItem } from "@covel/core";
import { formatEventBasis } from "./log-records.js";
import type { TurnRecord } from "./trial-traffic.js";

export function renderTurnsMarkdown(params: {
  readonly trialName: string;
  readonly arm: string;
  readonly run: number;
  readonly library: Library;
  readonly turns: readonly TurnRecord[];
}): string {
  const { trialName, arm, run, library, turns } = params;
  const out = [`# Trial: ${trialName} — arm: ${arm}, run: ${run}`, ""];

  const states = [...library.items.values()]
    .filter((i): i is StateItem => i.type === "state")
    .sort((a, b) => (a.ref < b.ref ? -1 : 1));
  out.push("## States");
  if (states.length === 0) {
    out.push("(none)", "");
  } else {
    out.push("| ref | name | start | range | rule |");
    out.push("| --- | --- | --- | --- | --- |");
    for (const st of states) {
      const start =
        st.each === "character"
          ? `${fmtVal(st.initial)} (each: character)`
          : fmtVal(st.initial);
      out.push(
        `| ${escCell(st.ref)} | ${escCell(st.name)} | ${escCell(start)} | ${escCell(describeStateRange(st))} | ${escCell(st.rule ?? "")} |`,
      );
    }
    out.push("");
  }

  for (const t of turns) {
    out.push(
      t.ok ? `## Turn ${t.turn}` : `## Turn ${t.turn} (failed)`,
      "### Player",
      quoteLines(t.playerLine ?? "(opening)"),
      "",
      "### Story",
      quoteLines(t.story || (t.error ? `(failed: ${t.error})` : "(empty)")),
      "",
      "### Tool calls",
    );
    if (t.toolCalls.length === 0 && t.extraAbilityCalls.length === 0) {
      out.push("- (none)");
    }
    for (const tc of t.toolCalls) {
      const argStr = tc.isAbility
        ? oneLine(toText(tc.input))
        : clip(oneLine(toText(tc.input)));
      let resPart = "";
      if (tc.result !== undefined) {
        const body =
          tc.name === "look" ? clip(oneLine(tc.result)) : oneLine(tc.result);
        resPart = ` -> ${body}`;
      }
      out.push(`- [${tc.role}] ${tc.name}(${argStr})${resPart}`);
    }
    for (const ac of t.extraAbilityCalls) {
      out.push(
        `- [${formatActor(ac.by)}] ${ac.ability}(${oneLine(JSON.stringify(ac.input))}) -> ${oneLine(JSON.stringify(ac.output))}`,
      );
    }

    out.push("", "### Changes");
    if (t.changes.length === 0) out.push("- (none)");
    for (const { by, change } of t.changes) {
      const key = change.key ? `[${change.key}]` : "";
      const field = change.path.length ? `.${change.path.join(".")}` : "";
      const why = change.why ? ` (${oneLine(change.why)})` : "";
      out.push(
        `- [${formatActor(by)}] ${change.state}${key}${field}: ${oneLine(fmtVal(change.before))} -> ${oneLine(fmtVal(change.after))}${why}`,
      );
    }

    out.push("", "### Also recorded");
    const extras: string[] = [];
    for (const c of t.created) {
      const desc = c.text ? ` — ${oneLine(c.text)}` : "";
      extras.push(
        `- created ${c.type} [${formatActor(c.by)}]: ${c.ref} (${oneLine(c.name)})${desc}`,
      );
    }
    for (const tr of t.triggers) {
      if (tr.status === "reset") continue;
      const trig = library.items.get(tr.trigger);
      const caseTag =
        trig?.type === "trigger" &&
        tr.outcome !== undefined &&
        trig.outcomes[tr.outcome]?.if
          ? ` [${oneLine(trig.outcomes[tr.outcome]!.if!)}]`
          : "";
      const basisTag = tr.basis ? ` (${formatEventBasis(tr.basis)})` : "";
      const reasonTag = tr.reason ? ` — ${oneLine(tr.reason)}` : "";
      extras.push(
        `- trigger ${tr.status}: ${tr.trigger}${caseTag}${basisTag}${reasonTag}`,
      );
    }
    for (const rev of t.reveals) {
      extras.push(`- revealed [${formatActor(rev.by)}]: ${rev.item}`);
    }
    for (const end of t.endings) {
      extras.push(
        `- ending [${formatActor(end.by)}]: ${oneLine(end.text)}`,
      );
    }
    if (t.keeperSummary !== undefined) {
      extras.push(`- keeper summary: ${oneLine(t.keeperSummary)}`);
    }
    if (extras.length === 0) out.push("- (none)");
    else out.push(...extras);

    out.push("", "### Problems");
    if (t.problems.length === 0) out.push("- (none)");
    else for (const msg of t.problems) out.push(`- ${oneLine(msg)}`);

    if (t.ok) out.push("", "missing:", "wrong:", "invented:", "");
    else out.push("");
  }
  return out.join("\n");
}

function describeStateRange(st: StateItem): string {
  let base: string;
  switch (st.spec.kind) {
    case "number": {
      const { min, max } = st.spec;
      if (min !== undefined && max !== undefined) base = `${min}..${max}`;
      else if (min !== undefined) base = `>= ${min}`;
      else if (max !== undefined) base = `<= ${max}`;
      else base = "number";
      break;
    }
    case "text":
      base = st.spec.options ? st.spec.options.join(" / ") : "text";
      break;
    case "flag":
      base = "true / false";
      break;
    case "list":
      base = st.spec.max !== undefined ? `list (max ${st.spec.max})` : "list";
      break;
    case "record":
      base = st.spec.fields
        ? `{${Object.keys(st.spec.fields).join(", ")}}`
        : "record";
      break;
  }
  return st.byOwner ? `${base} [locked]` : base;
}

const quoteLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
const formatActor = (a: Actor) => ("ref" in a ? `${a.kind} ${a.ref}` : a.kind);
const fmtVal = (v: Json) => (typeof v === "string" ? v : JSON.stringify(v));
const toText = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const escCell = (s: string) => oneLine(s).replace(/\|/g, "\\|");
const clip = (s: string) => (s.length > 160 ? `${s.slice(0, 157)}...` : s);
