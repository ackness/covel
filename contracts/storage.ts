import type { Step } from "#kernel";

// Only the first SQL row carries the generation. Keep it out of portable saves.
export function encodeStep(step: Step, generation: string | null) {
  return JSON.stringify(step.seq === 0 && generation !== null ? { ...step, generation } : step);
}

export function decodeLog(rows: Record<string, unknown>[]) {
  const steps = rows.map(({ step }) => (typeof step === "string" ? JSON.parse(step) : step) as Step & { generation?: string | null });
  const generation = steps[0]?.generation ?? null;
  if (steps[0]) delete steps[0].generation;
  return { generation, steps };
}
