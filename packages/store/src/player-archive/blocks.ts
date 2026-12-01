import { mediaRefSchema } from "@covel/shared";
import {
  publicInteraction,
  publicInteractionSchema,
  readBlockInteractionRef,
} from "@covel/shared/actions";
import { z } from "zod";

export const archiveMediaSchema = mediaRefSchema.pick({
  id: true,
  mime: true,
  size: true,
});

const text = z.string();
const displayProps = z.object({
  title: text.optional(),
  content: text.optional(),
  category: text.optional(),
  rarity: text.optional(),
  tags: z.array(text).optional(),
  message: text.optional(),
  label: text.optional(),
});
const displayItem = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text }),
  z.object({ type: z.literal("card"), ...displayProps.shape }),
  z.object({
    type: z.literal("notice"),
    title: text.optional(),
    message: text.optional(),
  }),
  z.object({
    type: z.literal("media"),
    ref: archiveMediaSchema,
    alt: text.optional(),
  }),
  z.object({ type: z.literal("unsupported") }),
]);

export const archiveBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("interaction"),
    turnId: text,
    interactionId: text,
    display: publicInteractionSchema,
  }),
  z.object({
    type: z.literal("media"),
    modality: text,
    ref: archiveMediaSchema,
    caption: text.optional(),
  }),
  z.object({ type: z.literal("display"), items: z.array(displayItem) }),
  z.object({ type: z.literal("unsupported") }),
]);

const unsupported = { type: "unsupported" } as const;
export type ArchiveBlock = z.infer<typeof archiveBlockSchema>;

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseOptional<T>(
  schema: z.ZodType<T>,
  value: unknown,
): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function displayItems(raw: unknown): z.infer<typeof displayItem>[] {
  if (typeof raw === "string" && raw.trim())
    return [{ type: "text", text: raw }];
  const input = record(raw);
  const items: z.infer<typeof displayItem>[] = [];
  const pending = [record(input.spec ?? input)];
  while (pending.length > 0) {
    const node = pending.pop()!;
    // 不解释动态可见性表达式，也不导出明确隐藏的节点。
    if (node.visible !== undefined && node.visible !== true) continue;
    switch (node.type ?? node.component) {
      case "Stack":
      case "Row":
      case "Grid":
        if (Array.isArray(node.children)) {
          for (let i = node.children.length - 1; i >= 0; i--)
            pending.push(record(node.children[i]));
        }
        break;
      case "Text":
      case "Prose": {
        const { content } = record(node.props);
        if (typeof content === "string")
          items.push({ type: "text", text: content });
        else items.push(unsupported);
        break;
      }
      case "EntryCard":
      case "Card": {
        const props = parseOptional(displayProps, node.props);
        items.push(props ? { type: "card", ...props } : unsupported);
        break;
      }
      case "Image":
      case "Media":
      case "AudioPlayer": {
        const props = record(node.props);
        const ref =
          parseOptional(archiveMediaSchema, props.ref) ??
          parseOptional(archiveMediaSchema, props.src);
        if (ref)
          items.push({
            type: "media",
            ref,
            ...(typeof props.alt === "string" ? { alt: props.alt } : {}),
          });
        else items.push(unsupported);
        break;
      }
      case "Alert":
        items.push(notice(node.props));
        break;
      default:
        items.push(unsupported);
    }
  }
  return items.length > 0 ? items : [unsupported];
}

function notice(value: unknown): z.infer<typeof displayItem> {
  const { title, message } = record(value);
  return {
    type: "notice",
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof message === "string" ? { message } : {}),
  };
}

export function projectArchiveBlock(
  value: unknown,
  turnId: string | undefined,
): ArchiveBlock {
  const block = record(value);
  const data = record(block.data ?? block);
  // 这里只读取已经落盘、供玩家展示的结构，不投影 UI 的处理程序、动作参数或数据绑定。
  switch (block.type) {
    case "interactive_form":
    case "interactive_choice":
    case "interactive_confirmation": {
      const display = publicInteraction(block);
      if (display.type === "unavailable") return unsupported;
      return {
        type: "interaction",
        ...readBlockInteractionRef(block, turnId),
        display,
      };
    }
    case "asset.generate": {
      const ref = parseOptional(archiveMediaSchema, data.ref);
      if (!ref || typeof data.modality !== "string") return unsupported;
      const caption = record(data.meta).caption;
      return {
        type: "media",
        modality: data.modality,
        ref,
        ...(typeof caption === "string" ? { caption } : {}),
      };
    }
    case "ui.render":
      return Array.isArray(data.parts)
        ? {
            type: "display",
            items: data.parts.flatMap((part: unknown) =>
              displayItems(record(part).content),
            ),
          }
        : unsupported;
    case "ui-spec":
      return { type: "display", items: displayItems(data.spec) };
    case "notification":
      return { type: "display", items: [notice(data)] };
    default:
      return unsupported;
  }
}
