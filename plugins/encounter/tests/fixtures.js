import { makeRandom } from "@covel/plugin-test-utils";

export const schema = {
  attributes: [
    {
      id: "might",
      name: "Might",
      type: "number",
      min: 1,
      max: 20,
      defaultValue: 10,
      category: "abilities",
    },
    {
      id: "agility",
      name: "Agility",
      type: "number",
      min: 1,
      max: 20,
      defaultValue: 10,
      category: "abilities",
    },
    {
      id: "hp",
      name: "Hit points",
      type: "number",
      min: 0,
      max: 12,
      defaultValue: 12,
      category: "stats",
    },
  ],
};

export const hound = {
  id: "barrow-hound",
  name: "Barrow hound",
  hp: 11,
  armorClass: 12,
  attack: 4,
  damage: "1d6+2",
  morale: 3,
};

export const rules = {
  id: "rules",
  attackAttributes: ["might", "agility"],
  armorAttribute: "agility",
  downed: "Your friends drag you out.",
};

/**
 * A function context with plugin data, a player (might 16, agility 14, 12 hit
 * points) and an optional bag of items.
 */
export function makeCtx({
  data = {},
  items,
  fields = {},
  locale = "en-US",
} = {}) {
  const store = new Map(
    Object.entries(data).map(([namespace, entries]) => [
      namespace,
      new Map(Object.entries(entries)),
    ]),
  );
  return {
    pluginId: "encounter",
    runtimeId: "encounter/tactician",
    sessionId: "sess-1",
    turnId: "turn-1",
    locale,
    random: makeRandom(7),
    world: {
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      characterSchema: schema,
      characters: [
        {
          id: "p1",
          type: "player",
          name: "Ada",
          version: 3,
          fields: { might: 16, agility: 14, hp: 12, ...fields },
        },
      ],
    },
    pluginData: {
      list: async (namespace) =>
        [...(store.get(namespace) ?? new Map())].map(([key, value]) => ({
          key,
          value,
        })),
      get: async (namespace, key) => store.get(namespace)?.get(key) ?? null,
    },
    ...(items
      ? {
          services: {
            discover: async (contract) =>
              contract === "inventory.bag@2"
                ? [{ pluginId: "inventory", name: "bag" }]
                : [],
            call: async () => ({ items, total: items.length }),
          },
        }
      : {}),
  };
}

/**
 * A fight plan with chosen dice: the player's two d20, the weapon dice
 * (1d6) and their critical set, each foe's two d20, damage dice and saving
 * throw, and the healing dice. The player has initiative 10, ahead of a foe
 * without one.
 */
export function fightPlan({
  attack = [15, 4],
  damage = [4],
  crit = [6],
  foes = {},
  hp = 12,
  standing,
  player = {},
  heals = {},
} = {}) {
  const foeList = standing ?? [
    {
      key: "barrow-hound",
      id: "barrow-hound",
      name: "Barrow hound",
      hp: 11,
      maxHp: 11,
      armorClass: 12,
      attack: 4,
      damage: "1d6+2",
      morale: 3,
      status: "active",
    },
  ];
  return {
    active: true,
    round: 1,
    available: { "barrow-hound": hound },
    foes: foeList,
    player: {
      id: "p1",
      name: "Ada",
      version: 3,
      hpAttribute: "hp",
      hp,
      maxHp: 12,
      armorClass: 12,
      attacks: [
        { id: "might", label: "Might", modifier: 3, bonus: 5 },
        { id: "agility", label: "Agility", modifier: 2, bonus: 4 },
      ],
      damage: "1d6",
      weapon: "Sword",
      initiative: 10,
      initiativeBonus: 2,
      conditions: [],
      saves: { might: 3, agility: 2, hp: 0 },
      restModifier: 0,
      hitDice: { die: "1d8", max: 2, left: 2 },
      heals: [],
      ...player,
    },
    dice: {
      attack,
      damage,
      crit,
      heals,
      foes: Object.fromEntries(
        foeList.map((foe) => [
          foe.key,
          { d20: [10, 10], damage: [3], crit: [5], save: 10, ...foes[foe.key] },
        ]),
      ),
    },
  };
}
