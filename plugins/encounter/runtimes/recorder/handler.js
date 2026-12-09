import {
  labelText,
  makeProposal,
  translate,
  withPendingProposals,
} from "@covel/plugin-handlers-utils";
import {
  playerAttack,
  receiptProblem,
  resolveRound,
  STATE_KEY,
  STATE_NAMESPACE,
  VIGOR_NAMESPACE,
} from "../../lib/rules.js";

const MESSAGE_NAMESPACE = "message";
const CHANGE_CONTRACT = "inventory.change@1";

const STATUS_COLORS = { active: "red", defeated: "green", fled: "amber" };

function statusLabel(ctx, status) {
  // Each text is a literal: the validator reads them from the source.
  const labels = {
    active: labelText(ctx, "Standing"),
    defeated: labelText(ctx, "Defeated"),
    fled: labelText(ctx, "Fled"),
  };
  return labels[status];
}

function conditionLabel(ctx, condition) {
  const labels = {
    poisoned: labelText(ctx, "Poisoned"),
    frightened: labelText(ctx, "Frightened"),
    prone: labelText(ctx, "Prone"),
  };
  return labels[condition];
}

function endText(ctx, end) {
  const texts = {
    victory: translate(ctx, "The fight is won."),
    fled: translate(ctx, "You get away."),
    parley: translate(ctx, "The fighting stops."),
    downed: translate(ctx, "You are down."),
  };
  return texts[end];
}

function blowLines(ctx, blow, line) {
  line(
    !blow.hit
      ? translate(ctx, "{foe} misses you ({roll}).", {
          foe: blow.name,
          roll: blow.text,
        })
      : blow.critical
        ? translate(
            ctx,
            "{foe} lands a critical hit on you for {damage} ({roll}).",
            { foe: blow.name, damage: blow.damage, roll: blow.text },
          )
        : translate(ctx, "{foe} hits you for {damage} ({roll}).", {
            foe: blow.name,
            damage: blow.damage,
            roll: blow.text,
          }),
  );
  if (blow.save)
    line(
      blow.save.saved
        ? translate(ctx, "You resist being {condition} ({roll}).", {
            condition: conditionLabel(ctx, blow.save.condition),
            roll: blow.save.text,
          })
        : translate(ctx, "You are {condition} ({roll}).", {
            condition: conditionLabel(ctx, blow.save.condition),
            roll: blow.save.text,
          }),
    );
}

function attackLines(ctx, attack, line) {
  line(
    !attack.hit
      ? translate(ctx, "You miss {foe} ({roll}).", {
          foe: attack.name,
          roll: attack.text,
        })
      : attack.critical
        ? translate(ctx, "Critical hit on {foe} for {damage} ({roll}).", {
            foe: attack.name,
            damage: attack.damage,
            roll: attack.text,
          })
        : translate(ctx, "You hit {foe} for {damage} ({roll}).", {
            foe: attack.name,
            damage: attack.damage,
            roll: attack.text,
          }),
  );
  if (attack.status === "defeated")
    line(translate(ctx, "{foe} falls.", { foe: attack.name }));
  if (attack.status === "fled")
    line(translate(ctx, "{foe} flees.", { foe: attack.name }));
}

/** What the chat shows of this turn's fighting or recovery, one line each. */
function messageLines(ctx, result) {
  const lines = [];
  const line = (text) => lines.push({ seq: lines.length + 1, text });
  if (result.kind === "start") {
    line(
      translate(ctx, "A fight begins: {foes}.", {
        foes: result.foes.map((foe) => foe.name).join(", "),
      }),
    );
    line(
      translate(ctx, "Initiative: you {you}, {foes}.", {
        you: result.initiative,
        foes: result.foes
          .map((foe) => `${foe.name} ${foe.initiative}`)
          .join(", "),
      }),
    );
    return lines;
  }
  if (result.kind === "rest") {
    const { rest } = result;
    if (rest.cameTo) line(translate(ctx, "You come to."));
    line(
      rest.kind === "long"
        ? translate(ctx, "You take a long rest.")
        : rest.spent.length
          ? translate(
              ctx,
              "You take a short rest and spend {count} hit dice ({rolls}).",
              { count: rest.spent.length, rolls: rest.spent.join(", ") },
            )
          : translate(ctx, "You take a short rest."),
    );
  }
  if (result.kind === "round") {
    for (const blow of result.opening) blowLines(ctx, blow, line);
    if (result.stood) line(translate(ctx, "You get up."));
    if (result.attack) attackLines(ctx, result.attack, line);
  }
  const use = result.use;
  if (use)
    line(
      translate(ctx, "You use {item} and heal {amount}.", {
        item: use.item,
        // What it gave: a full heal past the maximum gives less than rolled.
        amount: use.after - use.before,
      }),
    );
  if (result.kind === "round")
    for (const blow of result.foeAttacks) blowLines(ctx, blow, line);
  if (result.player.after !== result.player.before)
    line(translate(ctx, "Your hit points: {before} → {after}.", result.player));
  if (result.end) line(endText(ctx, result.end));
  return lines;
}

/** The fight as the panel draws it; kept after it ends, marked inactive. */
function stateRecord(ctx, plan, result, turn) {
  const ended = result.kind === "round" && result.end !== undefined;
  const conditions = result.kind === "round" ? result.conditions : [];
  return {
    active: !ended,
    playerId: plan.player.id,
    round: result.kind === "start" ? 0 : result.round,
    initiative:
      result.kind === "start" ? result.initiative : plan.player.initiative,
    conditions,
    ...(conditions.length
      ? {
          conditionsText: conditions
            .map((name) => conditionLabel(ctx, name))
            .join(", "),
        }
      : {}),
    ...(ended
      ? { result: result.end, resultText: endText(ctx, result.end) }
      : {}),
    ...(result.kind === "start" && turn !== undefined
      ? { startedTurn: turn }
      : {}),
    title:
      result.kind === "start"
        ? translate(ctx, "The fight begins")
        : translate(ctx, "Round {round}", { round: result.round }),
    player: { hp: result.player.after, maxHp: plan.player.maxHp },
    foes: result.foes.map((foe) => ({
      ...foe,
      statusLabel: statusLabel(ctx, foe.status),
      statusColor: STATUS_COLORS[foe.status],
    })),
  };
}

/**
 * Whether a bag operation of this turn already took `item` away: the story
 * may have removed it itself with an inventory tool before it sent the
 * receipt. The same item is then not taken twice.
 */
function alreadyRemoved(operations, item) {
  const wanted = item.trim().toLowerCase();
  return (Array.isArray(operations) ? operations : []).some((operation) => {
    if (operation?.contract !== CHANGE_CONTRACT) return false;
    const handled = Array.isArray(operation.request?.changes)
      ? operation.request.changes
      : operation.result?.results;
    return (
      Array.isArray(handled) &&
      handled.some(
        (change) =>
          change?.op === "remove" &&
          typeof change.item === "string" &&
          change.item.trim().toLowerCase() === wanted,
      )
    );
  });
}

/** Take one healing item from the player; false when it cannot be taken. */
async function useUp(ctx, item) {
  if (!ctx.services) return false;
  try {
    await ctx.services.call(
      {
        contract: CHANGE_CONTRACT,
        input: { changes: [{ op: "remove", item, quantity: 1 }] },
      },
      { signal: ctx.signal },
    );
    return true;
  } catch {
    ctx.signal?.throwIfAborted();
    return false;
  }
}

function titleOf(ctx, result) {
  if (result.kind === "rest")
    return result.rest.kind === "long"
      ? translate(ctx, "Long rest")
      : translate(ctx, "Short rest");
  return translate(ctx, "Healing");
}

/**
 * Record the story's `combat.round` receipt: check it against the turn the
 * tactician planned, apply the blows, the rest or the healing item, and keep
 * the fight, the hit dice left, the chat block and the player's hit points.
 * Nothing is written when the receipt does not match the plan or a healing
 * item cannot be taken from the bag.
 */
export default async function handler(ctx) {
  const plan = ctx.inputs?.plan?.value;
  if (!plan)
    return { outcome: "skipped", skipReason: "No fight was planned this turn" };
  const receipt = ctx.triggerEvent?.data;
  const problem = receiptProblem(plan, receipt);
  if (problem)
    return {
      outcome: "failed",
      error: `combat.round was not recorded: ${problem}.`,
    };
  if (plan.active && receipt.attack) {
    const { hit } = playerAttack(plan, receipt.attack);
    if (hit !== receipt.attack.hit)
      return {
        outcome: "failed",
        error: `combat.round was not recorded: the attack ${hit ? "hits" : "misses"} by this round's dice.`,
      };
  }
  const result = resolveRound(plan, receipt);
  const used = result.use?.item;
  if (
    used &&
    !alreadyRemoved(ctx.inputs?.operations?.value?.operations, used) &&
    !(await useUp(ctx, used))
  )
    return {
      outcome: "failed",
      error: `combat.round was not recorded: ${used} could not be taken from the bag.`,
    };
  const turn = Number.isInteger(ctx.logicalTurn) ? ctx.logicalTurn : undefined;
  const fight = result.kind === "start" || result.kind === "round";
  const state = fight ? stateRecord(ctx, plan, result, turn) : undefined;
  const writes = [];
  if (state)
    writes.push({ namespace: STATE_NAMESPACE, key: STATE_KEY, value: state });
  if (result.kind === "rest")
    writes.push({
      namespace: VIGOR_NAMESPACE,
      key: plan.player.id,
      value: { hitDice: result.rest.hitDice.after },
    });
  const title = state?.title ?? titleOf(ctx, result);
  writes.push({
    // `__turnId` binds the block to this turn's message.
    namespace: MESSAGE_NAMESPACE,
    key: ctx.turnId,
    value: { __turnId: ctx.turnId, title, lines: messageLines(ctx, result) },
  });
  const proposals =
    result.player.after === result.player.before
      ? []
      : [
          makeProposal(ctx, new Date().toISOString(), "character.upsert", {
            id: plan.player.id,
            name: plan.player.name,
            fields: { [plan.player.hpAttribute]: result.player.after },
            expectedVersion: plan.player.version,
          }),
        ];
  return withPendingProposals(
    {
      outcome: "success",
      value: {
        kind: result.kind,
        ...(state ? { round: state.round } : {}),
        ...(result.end ? { end: result.end } : {}),
      },
      effects: { pluginData: writes },
    },
    proposals,
  );
}
