import { describe, expect, it, vi } from "vitest";
import { MAX_SETTLE_WAIT_MS } from "@covel/shared";
import { createInProcessSessionLock } from "../../src/lib/session-lock.js";
import {
  createSettledSessionLock,
  type SettlingJob,
} from "../../src/routes/api/plugin-rpc/settled-session-lock.js";

function setup() {
  const raw = createInProcessSessionLock();
  let pending: readonly SettlingJob[] = [];
  const lock = createSettledSessionLock({
    sessionLock: raw,
    listPendingJobs: async () => pending,
    pollIntervalMs: 1,
  });
  return {
    raw,
    lock,
    setPending: (jobs: readonly SettlingJob[]) => {
      pending = jobs;
    },
  };
}

describe("settled session lock", () => {
  it("allows the worker to commit through the raw lock while the next execution waits", async () => {
    const { raw, lock, setPending } = setup();
    setPending([{ jobId: "previous" }]);
    const next = vi.fn(async () => "next-result");
    const provided = vi.fn();
    const result = lock.withLock(
      "session",
      { provideCredentials: provided },
      next,
    );
    await vi.waitFor(() => expect(provided).toHaveBeenCalled());
    expect(next).not.toHaveBeenCalled();
    await raw.withLock("session", async () => setPending([]));
    await expect(result).resolves.toBe("next-result");
    expect(next).toHaveBeenCalledOnce();
  });

  it("releases the lock when a job appeared between waiting and acquisition", async () => {
    const { raw, lock, setPending } = setup();
    let release!: () => void;
    let entered!: () => void;
    const acquired = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = raw.withLock("session", async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      setPending([{ jobId: "raced" }]);
    });
    await acquired;
    const next = vi.fn(async () => "done");
    const result = lock.withLock("session", {}, next);
    await Promise.resolve();
    release();
    await held;
    await raw.withLock("session", async () => {
      expect(next).not.toHaveBeenCalled();
      setPending([]);
    });
    await expect(result).resolves.toBe("done");
  });

  it("times out once without cancelling the job and permits a late commit", async () => {
    const { raw, lock, setPending } = setup();
    setPending([{ jobId: "slow", maxSettleWaitMs: 10 }]);
    const onTimeout = vi.fn();
    await expect(
      lock.withLock("session", { onTimeout }, async () => "partial"),
    ).resolves.toBe("partial");
    expect(onTimeout).toHaveBeenCalledOnce();
    expect(onTimeout.mock.calls[0]?.[0]).toMatchObject({
      pendingJobIds: ["slow"],
    });
    await raw.withLock("session", async () => setPending([]));
    await expect(
      lock.withLock("session", { onTimeout }, async () => "complete"),
    ).resolves.toBe("complete");
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it("does not wait for a job the worker cannot start, and reports it", async () => {
    const { lock, setPending } = setup();
    setPending([
      { jobId: "no-credentials", maxSettleWaitMs: 60_000, runnable: false },
    ]);
    const onTimeout = vi.fn();
    const onSkipped = vi.fn();
    const provideCredentials = vi.fn();
    const startedAt = performance.now();
    await expect(
      lock.withLock(
        "session",
        {
          onTimeout,
          onSkipped,
          provideCredentials,
          providedJobIds: new Set(["no-credentials"]),
        },
        async () => "admitted",
      ),
    ).resolves.toBe("admitted");
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(provideCredentials).not.toHaveBeenCalled();
    expect(onSkipped).toHaveBeenCalledOnce();
    expect(onSkipped).toHaveBeenCalledWith({
      skippedJobIds: ["no-credentials"],
    });
  });

  it("still waits for a runnable job next to one it skips", async () => {
    const { raw, lock, setPending } = setup();
    setPending([
      { jobId: "no-credentials", runnable: false },
      { jobId: "running", runnable: true },
    ]);
    const provided = vi.fn();
    const next = vi.fn(async () => "next");
    const result = lock.withLock(
      "session",
      { provideCredentials: provided },
      next,
    );
    await vi.waitFor(() => expect(provided).toHaveBeenCalled());
    expect(next).not.toHaveBeenCalled();
    await raw.withLock("session", async () =>
      setPending([{ jobId: "no-credentials", runnable: false }]),
    );
    await expect(result).resolves.toBe("next");
  });

  it("clamps persisted settle waits to the kernel ceiling", async () => {
    const { lock, setPending } = setup();
    setPending([{ jobId: "stalling", maxSettleWaitMs: 10 * 60_000 }]);
    const onTimeout = vi.fn();
    await expect(
      lock.withLock(
        "session",
        {
          onTimeout,
          waitBudget: {
            startedAt: performance.now() - MAX_SETTLE_WAIT_MS - 1,
            deadline: Infinity,
          },
        },
        async () => "admitted",
      ),
    ).resolves.toBe("admitted");
    expect(onTimeout).toHaveBeenCalledOnce();
  });

  it("preserves the earliest deadline when an entry retries after releasing its runtime lock", async () => {
    const { lock, setPending } = setup();
    const waitBudget = {
      startedAt: performance.now() - 100,
      deadline: Infinity,
    };
    const onTimeout = vi.fn();
    setPending([{ jobId: "first", maxSettleWaitMs: 10 }]);
    await lock.withLock("session", { waitBudget, onTimeout }, async () => {});
    expect(waitBudget.deadline).toBe(waitBudget.startedAt + 10);
    setPending([{ jobId: "raced", maxSettleWaitMs: 60_000 }]);
    await lock.withLock("session", { waitBudget, onTimeout }, async () => {});
    expect(waitBudget.deadline).toBe(waitBudget.startedAt + 10);
    expect(onTimeout).toHaveBeenCalledTimes(2);
    expect(onTimeout.mock.lastCall?.[0].pendingJobIds).toEqual(["raced"]);
  });

  it("aborts only this waiter and leaves the job available to another waiter", async () => {
    const { raw, lock, setPending } = setup();
    setPending([{ jobId: "running" }]);
    const controller = new AbortController();
    const next = vi.fn(async () => undefined);
    const result = lock.withLock(
      "session",
      { signal: controller.signal },
      next,
    );
    const rejected = expect(result).rejects.toThrow("stop waiting");
    controller.abort(new Error("stop waiting"));
    await rejected;
    expect(next).not.toHaveBeenCalled();
    await raw.withLock("session", async () => setPending([]));
    await lock.withLock("session", {}, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it("does not execute a cancelled callback after its raw lock acquire completes", async () => {
    const { raw, lock } = setup();
    let release!: () => void;
    let entered!: () => void;
    const acquired = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = raw.withLock(
      "session",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          entered();
        }),
    );
    await acquired;
    const controller = new AbortController();
    const next = vi.fn(async () => undefined);
    const result = lock.withLock(
      "session",
      { signal: controller.signal },
      next,
    );
    const rejected = expect(result).rejects.toThrow("cancelled");
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(new Error("cancelled"));
    await rejected;
    release();
    await held;
    expect(next).not.toHaveBeenCalled();
  });

  it("lets a nested framework mutation reuse the admitted execution", async () => {
    const { lock, setPending } = setup();
    await expect(
      lock.withLock("session", {}, async () => {
        setPending([{ jobId: "created-by-this-execution" }]);
        return lock.withLock("session", {}, async () => "nested");
      }),
    ).resolves.toBe("nested");
  });

  it("offers credentials to a job that arrived after handoff but before the first poll", async () => {
    const { lock, setPending } = setup();
    setPending([{ jobId: "late", runnable: false }]);
    const onSkipped = vi.fn();
    const provideCredentials = vi.fn(() => setPending([]));
    await lock.withLock(
      "session",
      { provideCredentials, onSkipped },
      async () => {
        expect(provideCredentials).toHaveBeenCalledOnce();
      },
    );
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it("offers credentials once to a newly arrived unrunnable job before skipping it", async () => {
    const { raw, lock, setPending } = setup();
    let release!: () => void;
    let entered!: () => void;
    const acquired = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = raw.withLock("session", async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      // Enqueued while waiter was blocked on the lock, with no credentials yet.
      setPending([{ jobId: "raced-no-creds", runnable: false }]);
    });
    await acquired;

    const onSkipped = vi.fn();
    const provideCredentials = vi.fn((jobs: readonly SettlingJob[]) => {
      if (jobs.some((j) => j.jobId === "raced-no-creds")) {
        // Providing this waiter's request credentials makes the job runnable.
        setPending([{ jobId: "raced-no-creds", runnable: true }]);
      }
    });
    const next = vi.fn(async () => "settled-after-handoff");
    const result = lock.withLock(
      "session",
      { provideCredentials, onSkipped },
      next,
    );
    await Promise.resolve();
    release();
    await held;

    // Wait until credentials were offered and the waiter released the lock to let the worker run.
    await vi.waitFor(() => expect(provideCredentials).toHaveBeenCalled());
    expect(next).not.toHaveBeenCalled();
    expect(onSkipped).not.toHaveBeenCalled();

    // Worker finishes the job and clears pending.
    await raw.withLock("session", async () => setPending([]));
    await expect(result).resolves.toBe("settled-after-handoff");
    expect(next).toHaveBeenCalledOnce();
    expect(onSkipped).not.toHaveBeenCalled();
  });
});
