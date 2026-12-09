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
} from "../../lib/rules.js";

const MESSAGE_NAMESPACE = "message";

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

function endText(ctx, end) {
  const texts = {
    victory: translate(ctx, "The fight is won."),
    fled: translate(ctx, "You get away."),
    parley: translate(ctx, "The fighting stops."),
    downed: translate(ctx, "You are down."),
  };
  return texts[end];
}

/** What the chat shows of this turn's fighting, one line each. */
function messageLines(ctx, result) {
  const lines = [];
  const line = (text) => lines.push({ seq: lines.length + 1, text });
  if (result.kind === "start") {
    line(
      translate(ctx, "A fight begins: {foes}.", {
        foes: result.foes.map((foe) => foe.name).join(", "),
      }),
    );
    return lines;
  }
  const { attack } = result;
  if (attack) {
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
  for (const blow of result.foeAttacks)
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
  if (result.player.after !== result.player.before)
    line(translate(ctx, "Your hit points: {before} → {after}.", result.player));
  if (result.end) line(endText(ctx, result.end));
  return lines;
}

/** The fight as the panel draws it; kept after it ends, marked inactive. */
function stateRecord(ctx, plan, result, turn) {
  const ended = result.kind === "round" && result.end !== undefined;
  return {
    active: !ended,
    round: result.kind === "start" ? 0 : result.round,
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
 * Record the story's `combat.round` receipt: check it against the round the
 * tactician planned, apply the blows, and keep the fight, the chat block and
 * the player's hit points. Nothing is written when the receipt does not
 * match the plan.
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
  const turn = Number.isInteger(ctx.logicalTurn) ? ctx.logicalTurn : undefined;
  const state = stateRecord(ctx, plan, result, turn);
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
        round: state.round,
        ...(result.end ? { end: result.end } : {}),
      },
      effects: {
        pluginData: [
          { namespace: STATE_NAMESPACE, key: STATE_KEY, value: state },
          {
            // `__turnId` binds the block to this turn's message.
            namespace: MESSAGE_NAMESPACE,
            key: ctx.turnId,
            value: {
              __turnId: ctx.turnId,
              title: state.title,
              lines: messageLines(ctx, result),
            },
          },
        ],
      },
    },
    proposals,
  );
}
