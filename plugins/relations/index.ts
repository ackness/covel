import { z } from "zod";
import { definePlugin, fail, view, type Ctx, type Text } from "#kernel";
import { facts } from "#contracts/facts";
import { attitudeSchema, entityKindSchema, relationEdgeSchema, relationNodeSchema, relations } from "#contracts/relations";

const entitySchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  kind: entityKindSchema.default("person").describe("person or faction"),
  aliases: z.array(z.string().trim().min(1)).default([]).describe("Other names for matching"),
  about: z.string().trim().max(200).optional().describe("Short description shown to players"),
  hidden: z.boolean().default(false).describe("Keep out of player views and notices until revealed"),
});

const initialRelationSchema = z.strictObject({
  from: z.string().trim().min(1).describe("Id or name of the first person or faction"),
  to: z.string().trim().min(1).describe("Id or name of the second person or faction"),
  label: z.string().trim().min(1).max(60).describe("Relationship label"),
  attitude: attitudeSchema.default("neutral"),
  mutual: z.boolean().default(true),
  note: z.string().trim().max(200).optional(),
  hidden: z.boolean().default(false).describe("Keep secret from players until revealed"),
});

type Entity = z.infer<typeof entitySchema>;

function indexConfigured(entities: readonly Entity[]) {
  const byId = new Map<string, { idx: number; entity: Entity }>();
  const byLower = new Map<string, { idx: number; entity: Entity }>();
  entities.forEach((entity, idx) => {
    byId.set(entity.id, { idx, entity });
    for (const key of [entity.name, ...entity.aliases]) {
      const low = key.toLowerCase();
      if (!byLower.has(low)) byLower.set(low, { idx, entity });
    }
  });
  return {
    hasId: (id: string) => byId.has(id),
    find(query: string, lower = query.toLowerCase()): Entity | undefined {
      const idHit = byId.get(query), lowHit = byLower.get(lower);
      return idHit && lowHit ? (idHit.idx <= lowHit.idx ? idHit.entity : lowHit.entity) : (idHit?.entity ?? lowHit?.entity);
    },
  };
}

const settings = z
  .strictObject({
    entities: z.array(entitySchema).default([]).meta({ description: "People and factions known in this world", grows: true }),
    relations: z.array(initialRelationSchema).default([]).meta({ description: "Starting relationships between people and factions", grows: true }),
  })
  .refine(({ entities }) => new Set(entities.map((e) => e.id)).size === entities.length, "entities must have distinct ids")
  .refine(({ entities, relations: rels }) => {
    const configured = indexConfigured(entities);
    const idOf = (ref: string) => configured.find(ref)?.id ?? ref.toLowerCase();
    return rels.every((r) => idOf(r.from) !== idOf(r.to));
  }, "a relation needs two different sides");

const storedEdgeSchema = relationEdgeSchema.extend({ removed: z.boolean().optional() });
type Node = z.infer<typeof relationNodeSchema>;
type Edge = z.infer<typeof relationEdgeSchema>;
type StoredEdge = z.infer<typeof storedEdgeSchema>;

const state = {
  nodes: z.record(z.string(), relationNodeSchema).default({}),
  edges: z.record(z.string(), storedEdgeSchema).default({}),
};
type C = Ctx<{}, typeof state, typeof settings>;

const chunk = <T>(xs: T[], n = 100): T[][] => (xs.length <= n ? [xs] : Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n)));
const mutualKey = (a: string, b: string) => JSON.stringify(a < b ? ["m", a, b] : ["m", b, a]);
const directedKey = (a: string, b: string) => JSON.stringify(["d", a, b]);
const edgeKey = (e: { from: string; to: string; mutual: boolean }) => (e.mutual ? mutualKey(e.from, e.to) : directedKey(e.from, e.to));

function storedEdgeKey(rawKey: string, stored: StoredEdge): string {
  const canonical = edgeKey(stored);
  if (rawKey === canonical) return canonical;
  // Earlier saves stored reversed drop tombstones under `${to}>${from}` with `from`/`to` unswapped.
  if (!stored.mutual && stored.removed && rawKey === `${stored.to}>${stored.from}`) return directedKey(stored.to, stored.from);
  return canonical;
}

function clearStoredKey(edges: Record<string, StoredEdge>, canonical: string): void {
  for (const [key, stored] of Object.entries(edges))
    if (key !== canonical && storedEdgeKey(key, stored) === canonical) delete edges[key];
}

type MatchedEntity = Node & { configured?: Entity };

function buildEntityIndex(ctx: C, dynamic: Record<string, Node>) {
  const configured = indexConfigured(ctx.settings.entities);
  const dynByLower = new Map<string, Node>();
  for (const node of Object.values(dynamic)) {
    const low = node.name.toLowerCase();
    if (!dynByLower.has(low)) dynByLower.set(low, node);
  }
  const relByLower = new Map<string, string>();
  for (const rel of ctx.settings.relations) {
    if (rel.hidden) continue;
    for (const ref of [rel.from, rel.to]) {
      const low = ref.toLowerCase();
      if (!relByLower.has(low)) relByLower.set(low, ref);
    }
  }
  return {
    hasConfiguredId: configured.hasId,
    addDynamic(node: Node) {
      const low = node.name.toLowerCase();
      if (!dynByLower.has(low)) dynByLower.set(low, node);
    },
    match(query: string): MatchedEntity | undefined {
      const lower = query.toLowerCase();
      const entity = configured.find(query, lower);
      if (entity) return { id: entity.id, name: entity.name, kind: entity.kind, ...(entity.about ? { about: entity.about } : {}), configured: entity };
      const found = (Object.hasOwn(dynamic, query) ? dynamic[query] : undefined) ?? dynByLower.get(lower);
      if (found) return { ...found, configured: undefined };
      const ref = relByLower.get(lower);
      return ref === undefined ? undefined : { id: lower, name: ref, kind: "person", configured: undefined };
    },
  };
}

async function visibleGraph(ctx: C, nodesOverride?: Record<string, Node>) {
  const dynamicNodes = nodesOverride ?? (await ctx.state.get("nodes"));
  const dynamicEdges = await ctx.state.get("edges");
  const index = buildEntityIndex(ctx, dynamicNodes);
  const byId = new Map<string, Node>();
  for (const e of ctx.settings.entities)
    if (!e.hidden || Object.hasOwn(dynamicNodes, e.id))
      byId.set(e.id, { id: e.id, name: e.name, kind: e.kind, ...(e.about ? { about: e.about } : {}) });
  for (const node of Object.values(dynamicNodes)) if (!byId.has(node.id)) byId.set(node.id, node);

  const edgeMap = new Map<string, Edge>();
  const resolveVisibleId = (ref: string) => {
    const matched = index.match(ref);
    if (matched?.configured) return byId.has(matched.id) ? matched.id : undefined;
    const node: Node = matched
      ? { id: matched.id, name: matched.name, kind: matched.kind, ...(matched.about ? { about: matched.about } : {}) }
      : { id: ref.toLowerCase(), name: ref, kind: "person" };
    if (!byId.has(node.id)) byId.set(node.id, node);
    return node.id;
  };
  for (const rel of ctx.settings.relations) {
    if (rel.hidden) continue;
    const from = resolveVisibleId(rel.from);
    const to = resolveVisibleId(rel.to);
    if (!from || !to || from === to) continue;
    const edge: Edge = { from, to, label: rel.label, attitude: rel.attitude, mutual: rel.mutual, ...(rel.note ? { note: rel.note } : {}) };
    edgeMap.set(edgeKey(edge), edge);
  }
  for (const [rawKey, stored] of Object.entries(dynamicEdges)) {
    const key = storedEdgeKey(rawKey, stored);
    if (stored.removed) {
      edgeMap.delete(key);
      continue;
    }
    if (!byId.has(stored.from) || !byId.has(stored.to)) continue;
    const { removed: _, ...edge } = stored;
    edgeMap.set(key, edge);
  }
  return { nodes: [...byId.values()], edges: [...edgeMap.values()], byId, index };
}

function resolveOrCreate(
  ctx: C,
  query: string,
  kind: "person" | "faction" | undefined,
  dynamicNodes: Record<string, Node>,
  nextNodes: Record<string, Node>,
  index: ReturnType<typeof buildEntityIndex>,
): Node {
  const matched = index.match(query);
  if (matched) {
    const node: Node = { id: matched.id, name: matched.name, kind: matched.kind, ...(matched.about ? { about: matched.about } : {}) };
    if (matched.configured?.hidden && !Object.hasOwn(nextNodes, node.id)) {
      nextNodes[node.id] = node;
      index.addDynamic(node);
    }
    return node;
  }
  const taken = (id: string) => Object.hasOwn(dynamicNodes, id) || Object.hasOwn(nextNodes, id) || index.hasConfiguredId(id);
  const node: Node = { id: ctx.id("rel", taken), name: query, kind: kind ?? "person" };
  nextNodes[node.id] = node;
  index.addDynamic(node);
  return node;
}

/** Records relationships between people and factions for both narrative context and graph display. */
export default definePlugin({ id: "official.relations", state, settings })
  .provide(relations, {
    async set({ from, to, label, attitude, mutual, note, fromKind, toKind }, ctx) {
      const dynamicNodes = await ctx.state.get("nodes");
      const nextNodes = { ...dynamicNodes };
      const index = buildEntityIndex(ctx, nextNodes);
      const left = resolveOrCreate(ctx, from, fromKind, dynamicNodes, nextNodes, index);
      const right = resolveOrCreate(ctx, to, toKind, dynamicNodes, nextNodes, index);
      if (left.id === right.id) throw fail("invalid_input", "A relation needs two different sides");

      // Include newly revealed nodes so previously hidden configured edges for this pair are superseded cleanly.
      const current = await visibleGraph(ctx, nextNodes);
      const nextEdges: Record<string, StoredEdge> = { ...(await ctx.state.get("edges")) };
      const cleanNote = note || undefined;
      const edge: Edge = { from: left.id, to: right.id, label, attitude, mutual, ...(cleanNote ? { note: cleanNote } : {}) };
      const key = edgeKey(edge);
      // Fold away superseded directions for the same pair so contradicting relations never coexist.
      const drop = mutual
        ? [
            { from: left.id, to: right.id, mutual: false, key: directedKey(left.id, right.id) },
            { from: right.id, to: left.id, mutual: false, key: directedKey(right.id, left.id) },
          ]
        : [{ from: left.id, to: right.id, mutual: true, key: mutualKey(left.id, right.id) }];
      const activeKeys = new Set(current.edges.map(edgeKey));
      const storedKeys = new Set(Object.entries(nextEdges).map(([k, v]) => storedEdgeKey(k, v)));
      for (const old of drop) {
        if (activeKeys.has(old.key) || storedKeys.has(old.key)) {
          clearStoredKey(nextEdges, old.key);
          nextEdges[old.key] = { from: old.from, to: old.to, label: "", attitude: "neutral", mutual: old.mutual, removed: true };
        }
      }
      clearStoredKey(nextEdges, key);
      nextEdges[key] = edge;
      await ctx.state.set("nodes", nextNodes);
      await ctx.state.set("edges", nextEdges);
      await ctx.show({ type: "text", text: { key: "recorded", values: { from: left.name, to: right.name, label } } });
      return null;
    },
    async remove({ from, to }, ctx) {
      const { edges, byId, index } = await visibleGraph(ctx);
      const left = index.match(from)?.id ?? from.toLowerCase();
      const right = index.match(to)?.id ?? to.toLowerCase();
      const targets = edges.filter(
        (e) => (e.mutual && mutualKey(e.from, e.to) === mutualKey(left, right)) || (!e.mutual && e.from === left && e.to === right),
      );
      if (targets.length === 0) throw fail("not_found", `No active relation between ${from} and ${to}`);
      const nextEdges: Record<string, StoredEdge> = { ...(await ctx.state.get("edges")) };
      for (const target of targets) {
        const key = edgeKey(target);
        clearStoredKey(nextEdges, key);
        nextEdges[key] = { ...target, removed: true };
      }
      await ctx.state.set("edges", nextEdges);
      await ctx.show({ type: "text", text: { key: "ended", values: { from: byId.get(left)?.name ?? from, to: byId.get(right)?.name ?? to } } });
      return null;
    },
    async list(_, ctx) {
      const { nodes, edges } = await visibleGraph(ctx);
      return { nodes, edges };
    },
  })
  .provide(facts, {
    async tell(_, ctx) {
      const { edges, byId } = await visibleGraph(ctx);
      return Object.fromEntries(
        edges.map((e) => {
          const from = byId.get(e.from)?.name ?? e.from;
          const to = byId.get(e.to)?.name ?? e.to;
          const pair = ctx.t(e.mutual ? "pair_mutual" : "pair_oneway", { from, to });
          const desc = e.note ? ctx.t("edge_value_note", { label: e.label, attitude: e.attitude, note: e.note }) : ctx.t("edge_value", { label: e.label, attitude: e.attitude });
          return [`relations/${edgeKey(e)}`, `${pair}: ${desc}`];
        }),
      );
    },
    async check(_, ctx) {
      const { nodes, edges, byId } = await visibleGraph(ctx);
      const entityLines = nodes.map((n) => `- ${n.id}: ${n.name} (${n.kind})`);
      const edgeLines = edges.map(
        (e) => `- ${byId.get(e.from)?.name ?? e.from} ${e.mutual ? "<->" : "->"} ${byId.get(e.to)?.name ?? e.to}: ${e.label} (${e.attitude})${e.note ? ` - ${e.note}` : ""}`,
      );
      return {
        rules: ctx.t("rules"),
        current: [
          ...(entityLines.length ? [ctx.t("known_entities"), ...entityLines] : []),
          ...(edgeLines.length ? [ctx.t("known_relations"), ...edgeLines] : []),
        ].join("\n"),
      };
    },
  })
  .provide(view, {
    async show(_, ctx) {
      const { nodes, edges, byId } = await visibleGraph(ctx);
      if (nodes.length === 0 && edges.length === 0) return [];
      const describeEdge = (e: Edge): Text =>
        e.note
          ? { key: "edge_value_note", values: { label: e.label, attitude: e.attitude, note: e.note } }
          : { key: "edge_value", values: { label: e.label, attitude: e.attitude } };
      const rows: { name: Text; value: Text }[] = edges.length
        ? edges.map((e) => ({
            name: { key: e.mutual ? "pair_mutual" : "pair_oneway", values: { from: byId.get(e.from)?.name ?? e.from, to: byId.get(e.to)?.name ?? e.to } },
            value: describeEdge(e),
          }))
        : nodes.map((n) => ({ name: n.name, value: { key: n.kind === "faction" ? "kind_faction" : "kind_person" } }));
      return chunk(rows).map((part) => ({
        place: "panel" as const,
        block: { type: "card" as const, title: { key: edges.length ? "title" : "entities_title" }, rows: part },
      }));
    },
  });
