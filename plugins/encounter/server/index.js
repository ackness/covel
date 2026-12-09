import verifyRound from "../hooks/verify-round.js";

export default function (covel) {
  covel.on("PreToolUse", verifyRound);
}
