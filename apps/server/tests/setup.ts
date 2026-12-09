import { afterEach, vi } from "vitest";

afterEach(() => {
  if (vi.isFakeTimers()) vi.useRealTimers();
});
