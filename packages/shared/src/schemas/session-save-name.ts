import { z } from "zod";

export const MAX_SAVE_NAME_LENGTH = 80;
export const saveNameSchema = z.string().trim().max(MAX_SAVE_NAME_LENGTH);

export function sessionSaveName(metadata?: Readonly<Record<string, unknown>>) {
  if (!metadata?.saveName) return {};
  const result = saveNameSchema.safeParse(metadata.saveName);
  return result.success && result.data ? { saveName: result.data } : {};
}
