import type { Json } from "#kernel";
import type { SchemaNode } from "../../../web/messages.ts";

export type SchemaReadResult =
  | { ok: true; value: Record<string, Json> }
  | { ok: false; message: string };

export type SchemaFormHandle = {
  read: () => SchemaReadResult;
  reset: (next: Record<string, Json>) => void;
};

export type SchemaFormProps = {
  schema: SchemaNode;
  values: Record<string, Json>;
  labels?: Record<string, string>;
  disabled?: boolean;
  compact?: boolean;
  onChange?: (values: Record<string, Json>) => void;
  formRef?: { current: SchemaFormHandle | null };
};
