import requireRound from "../hooks/require-round.js";
import roundResult from "../hooks/round-result.js";
import verifyRound from "../hooks/verify-round.js";

export default function (covel) {
  covel.on("PreToolUse", verifyRound);
  covel.on("PostToolUse", roundResult);
  covel.on("ReviewAgentOutput", requireRound);
}
