const TARGETS = {
  easy: 8,
  normal: 12,
  hard: 16,
};

export default {
  abilities: {
    check: {
      description:
        "用 1d20 裁定一次有风险、有阻力或成败未卜的行动。应当调用：角色尝试翻越、潜行、说服戒备中的人、在恶劣环境下操作器械，或任何失败/代价会改变局势的尝试，必须在叙述结果前先调用并严格按返回值描写。不要调用：日常走路、开门、普通交谈、必然成功或毫无悬念的事，也不要对同一次尝试反复重掷。",
      input: {
        action: "text",
        difficulty: {
          kind: "text",
          options: ["easy", "normal", "hard"],
          optional: true,
        },
        bonus: { kind: "number", min: -5, max: 5, optional: true },
      },
      run({ difficulty = "normal", bonus = 0 }, ctx) {
        const target = TARGETS[difficulty] ?? TARGETS.normal;
        const roll = ctx.random(20);
        const total = roll + bonus;
        let outcome = "failure";
        if (roll === 20 || total >= target + 5) outcome = "great success";
        else if (total >= target) outcome = "success";
        else if (roll !== 1 && total >= target - 3)
          outcome = "success at a cost";
        return { roll, total, target, outcome };
      },
    },
  },
};
