import { useEffect } from "react";
import type { SchemaFormProps } from "@/components/schema-form-types.ts";

/**
 * Placeholder implementing the shared SchemaForm contract so Slice 2 (WorldEditor)
 * and Slice 4 (full SchemaForm + Settings) compile independently with zero overlap.
 */
export function SchemaForm({ values, formRef }: SchemaFormProps) {
  useEffect(() => {
    if (!formRef) return;
    formRef.current = { read: () => ({ ok: true, value: values }), reset: () => {} };
    return () => { formRef.current = null; };
  }, [formRef, values]);
  return null;
}
