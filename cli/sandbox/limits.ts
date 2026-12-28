export const limit = {
  bytes: 1_000_000, description: 100_000, depth: 24, schemas: 256, requests: 256, open: 32, vms: 16,
  cpu: 1000, computation: 10_000, grace: 250, start: 10_000, jobs: 32, total: 600_000,
  memory: 64_000_000, snapshot: 16_000_000, stack: 524288, idle: 220_000_000,
};

// Charge time in the VM, excluding waits for other calls and the host.
export function turnBudget(remaining = limit.computation, cap = limit.cpu) {
  const started = performance.now(), deadline = started + Math.min(cap, remaining);
  return { expired: () => performance.now() >= deadline, left: () => remaining - (performance.now() - started) };
}

export function wire(value: unknown) {
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > limit.bytes) throw Error("Sandbox message too large");
  return raw;
}
