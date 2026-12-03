/**
 * Regression coverage for config flow run lifecycle races and notifications:
 *
 * - Late results must never resurrect a terminal run state. A plugin reload
 *   (`replacePlugin`), engine shutdown, or expiry can cancel a run while a
 *   `step`/`poll` handler or a loopback auto-advance is still awaiting its
 *   plugin code; the result that arrives afterwards is discarded.
 * - The completion notification (`onRunCompleted`) is centralized in the
 *   engine's single active → completed transition and therefore fires exactly
 *   once per run across every entry path (start, step, device poll, loopback).
 * - Cancellation, shutdown and registration-failure rollback semantics are
 *   unchanged.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigFlowStep } from "@covel/shared/platform";
import type {
  LoopbackCallbackSession,
  LoopbackCallbackWaitResult,
} from "../../src/trust/loopback-callback.js";
import {
  createConfigFlowEngine,
  type ConfigFlowContextFactory,
  type ConfigFlowEngine,
} from "../../src/routes/api/bootstrap/config-flows.js";

type FlowRunContext = ReturnType<ConfigFlowContextFactory>;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeContextFactory(
  loopbackSession?: LoopbackCallbackSession,
): ConfigFlowContextFactory {
  return ({ pluginId, flowId, runId, signal, onLoopbackStarted }) =>
    ({
      pluginId,
      flowId,
      runId,
      signal,
      http: {},
      ...(loopbackSession
        ? {
            startLoopbackCallback: async () => {
              onLoopbackStarted(loopbackSession);
              return loopbackSession;
            },
          }
        : {}),
    }) as unknown as FlowRunContext;
}

function fakeLoopbackSession(
  waitForCallback: () => Promise<LoopbackCallbackWaitResult>,
): LoopbackCallbackSession {
  return {
    callbackUrl: "http://127.0.0.1:9999/cb",
    state: "st",
    port: 9999,
    canAccept: () => true,
    waitForCallback,
    close: async () => {},
  };
}

const FORM_STEP: ConfigFlowStep = {
  kind: "form",
  stepId: "form",
  title: "Credentials",
  fields: [],
};

const DEVICE_STEP: ConfigFlowStep = {
  kind: "device",
  stepId: "poll-device",
  title: "Authorize device",
  userCode: "ABCD-1234",
  verificationUri: "https://device.example/activate",
};

const BROWSER_STEP: ConfigFlowStep = {
  kind: "browser",
  stepId: "authorize",
  title: "Authorize",
  authorizeUrl: "https://auth.example/authorize",
  completion: "loopback",
};

const DONE_STEP: ConfigFlowStep = { kind: "done", title: "Done" };

describe("config flow engine run lifecycle", () => {
  const engines: ConfigFlowEngine[] = [];
  const completions: string[] = [];

  function createEngine(options?: {
    readonly ttlMs?: number;
    readonly now?: () => number;
  }): ConfigFlowEngine {
    const engine = createConfigFlowEngine({
      ...options,
      onRunCompleted: (snapshot) => {
        completions.push(snapshot.runId);
      },
    });
    engines.push(engine);
    return engine;
  }

  afterEach(async () => {
    for (const engine of engines.splice(0)) {
      await engine.close();
    }
    completions.length = 0;
  });

  it("fires the completion notification exactly once for a form step completion", async () => {
    const engine = createEngine();
    engine.register("p1", "form-flow", {
      start: async () => FORM_STEP,
      step: async () => DONE_STEP,
    });
    const started = await engine.start(
      "p1",
      "form-flow",
      {},
      makeContextFactory(),
    );
    expect(started.status).toBe("active");

    const stepped = await engine.step(
      "p1",
      "form-flow",
      started.runId,
      { stepId: "form" },
      makeContextFactory(),
    );
    expect(stepped.status).toBe("completed");
    expect(completions).toEqual([started.runId]);

    // Re-reading a completed run must never re-notify.
    for (let index = 0; index < 2; index += 1) {
      const snapshot = await engine.getRun(
        "p1",
        "form-flow",
        started.runId,
        makeContextFactory(),
      );
      expect(snapshot.status).toBe("completed");
    }
    expect(completions).toEqual([started.runId]);
  });

  it("fires the completion notification exactly once when start() completes immediately", async () => {
    const engine = createEngine();
    engine.register("p1", "instant-flow", {
      start: async () => DONE_STEP,
      step: async () => DONE_STEP,
    });
    const started = await engine.start(
      "p1",
      "instant-flow",
      {},
      makeContextFactory(),
    );
    expect(started.status).toBe("completed");
    expect(completions).toEqual([started.runId]);
  });

  it("fires the completion notification exactly once for a device poll completion", async () => {
    const engine = createEngine();
    let pollCalls = 0;
    engine.register("p1", "device-flow", {
      start: async () => DEVICE_STEP,
      step: async () => DONE_STEP,
      poll: async () => {
        pollCalls += 1;
        return DONE_STEP;
      },
    });
    const started = await engine.start(
      "p1",
      "device-flow",
      {},
      makeContextFactory(),
    );
    expect(started.status).toBe("active");

    const polled = await engine.getRun(
      "p1",
      "device-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(polled.status).toBe("completed");
    expect(pollCalls).toBe(1);
    expect(completions).toEqual([started.runId]);

    // Terminal runs are not polled or notified again.
    const again = await engine.getRun(
      "p1",
      "device-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(again.status).toBe("completed");
    expect(pollCalls).toBe(1);
    expect(completions).toEqual([started.runId]);
  });

  it("completes a browser run through loopback auto-advance with one notification", async () => {
    const engine = createEngine();
    const callback = deferred<LoopbackCallbackWaitResult>();
    engine.register("p1", "oauth-flow", {
      start: async (_input, ctx) => {
        await ctx.startLoopbackCallback?.();
        return BROWSER_STEP;
      },
      step: async () => DONE_STEP,
    });
    const session = fakeLoopbackSession(() => callback.promise);
    const started = await engine.start(
      "p1",
      "oauth-flow",
      {},
      makeContextFactory(session),
    );
    expect(started.step.kind).toBe("browser");

    callback.resolve({
      callbackUrl: "http://127.0.0.1:9999/cb?state=st&code=abc",
      query: { state: "st", code: "abc" },
    });
    await vi.waitFor(async () => {
      const snapshot = await engine.getRun(
        "p1",
        "oauth-flow",
        started.runId,
        makeContextFactory(),
      );
      expect(snapshot.status).toBe("completed");
    });
    expect(completions).toEqual([started.runId]);
  });

  it("keeps a run cancelled when a step result arrives after a plugin reload", async () => {
    const engine = createEngine();
    const entered = deferred<void>();
    const gate = deferred<ConfigFlowStep>();
    engine.register("p1", "form-flow", {
      start: async () => FORM_STEP,
      step: async () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const started = await engine.start(
      "p1",
      "form-flow",
      {},
      makeContextFactory(),
    );

    const stepPromise = engine.step(
      "p1",
      "form-flow",
      started.runId,
      { stepId: "form" },
      makeContextFactory(),
    );
    const rejection = expect(stepPromise).rejects.toMatchObject({
      status: 409,
      code: "flow_run_not_active",
    });
    await entered.promise;

    // The reload cancels the run while the step handler is still awaiting.
    engine.replacePlugin("p1", () => {});
    gate.resolve(DONE_STEP);
    await rejection;

    const snapshot = await engine.getRun(
      "p1",
      "form-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(snapshot.status).toBe("cancelled");
    expect(snapshot.step).toMatchObject({ kind: "form" });
    expect(completions).toEqual([]);
  });

  it("keeps a device run cancelled when a poll result arrives after a plugin reload", async () => {
    const engine = createEngine();
    const entered = deferred<void>();
    const gate = deferred<ConfigFlowStep>();
    engine.register("p1", "device-flow", {
      start: async () => DEVICE_STEP,
      step: async () => DONE_STEP,
      poll: async () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const started = await engine.start(
      "p1",
      "device-flow",
      {},
      makeContextFactory(),
    );

    const getPromise = engine.getRun(
      "p1",
      "device-flow",
      started.runId,
      makeContextFactory(),
    );
    await entered.promise;

    engine.replacePlugin("p1", () => {});
    gate.resolve(DONE_STEP);

    const snapshot = await getPromise;
    expect(snapshot.status).toBe("cancelled");
    expect(snapshot.step).toMatchObject({ kind: "device" });
    expect(completions).toEqual([]);

    const reread = await engine.getRun(
      "p1",
      "device-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(reread.status).toBe("cancelled");
  });

  it("keeps a browser run cancelled when a loopback result lands after a plugin reload", async () => {
    const engine = createEngine();
    const callback = deferred<LoopbackCallbackWaitResult>();
    const entered = deferred<void>();
    const gate = deferred<ConfigFlowStep>();
    engine.register("p1", "oauth-flow", {
      start: async (_input, ctx) => {
        await ctx.startLoopbackCallback?.();
        return BROWSER_STEP;
      },
      step: async () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const session = fakeLoopbackSession(() => callback.promise);
    const started = await engine.start(
      "p1",
      "oauth-flow",
      {},
      makeContextFactory(session),
    );

    callback.resolve({
      callbackUrl: "http://127.0.0.1:9999/cb?state=st&code=abc",
      query: { state: "st", code: "abc" },
    });
    // Wait until the auto-advance has entered the plugin step handler so the
    // reload below is guaranteed to interleave with the in-flight callback.
    await entered.promise;
    engine.replacePlugin("p1", () => {});
    gate.resolve(DONE_STEP);

    // getRun serializes behind the auto-advance on the same run, so once it
    // resolves the late loopback result has been fully processed.
    const snapshot = await engine.getRun(
      "p1",
      "oauth-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(snapshot.status).toBe("cancelled");
    expect(snapshot.step).toMatchObject({ kind: "browser" });
    expect(completions).toEqual([]);
  });

  it("keeps a browser run cancelled when the loopback step throws after a plugin reload", async () => {
    const engine = createEngine();
    const callback = deferred<LoopbackCallbackWaitResult>();
    const entered = deferred<void>();
    const gate = deferred<ConfigFlowStep>();
    engine.register("p1", "oauth-flow", {
      start: async (_input, ctx) => {
        await ctx.startLoopbackCallback?.();
        return BROWSER_STEP;
      },
      step: async () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const session = fakeLoopbackSession(() => callback.promise);
    const started = await engine.start(
      "p1",
      "oauth-flow",
      {},
      makeContextFactory(session),
    );

    callback.resolve({
      callbackUrl: "http://127.0.0.1:9999/cb?state=st&code=abc",
      query: { state: "st", code: "abc" },
    });
    await entered.promise;
    engine.replacePlugin("p1", () => {});
    gate.reject(new Error("provider rejected the authorization code"));

    const snapshot = await engine.getRun(
      "p1",
      "oauth-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(snapshot.status).toBe("cancelled");
    expect(snapshot.step).toMatchObject({ kind: "browser" });
    expect(completions).toEqual([]);
  });

  it("still marks a live run failed when the loopback step handler throws", async () => {
    const engine = createEngine();
    const callback = deferred<LoopbackCallbackWaitResult>();
    const entered = deferred<void>();
    const gate = deferred<ConfigFlowStep>();
    engine.register("p1", "oauth-flow", {
      start: async (_input, ctx) => {
        await ctx.startLoopbackCallback?.();
        return BROWSER_STEP;
      },
      step: async () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const session = fakeLoopbackSession(() => callback.promise);
    const started = await engine.start(
      "p1",
      "oauth-flow",
      {},
      makeContextFactory(session),
    );

    callback.resolve({
      callbackUrl: "http://127.0.0.1:9999/cb?state=st&code=bad",
      query: { state: "st", code: "bad" },
    });
    await entered.promise;
    gate.reject(new Error("provider rejected the authorization code"));

    // Chained behind the auto-advance: once this read resolves, the failure
    // transition has been applied.
    const snapshot = await engine.getRun(
      "p1",
      "oauth-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(snapshot.status).toBe("failed");
    expect(snapshot.step).toMatchObject({
      kind: "error",
      code: "loopback_step_failed",
    });
    expect(completions).toEqual([]);
  });

  it("does not publish an initial step that arrives after expiry", async () => {
    let clock = 0;
    const engine = createEngine({ ttlMs: 100, now: () => clock });
    engine.register("p1", "slow-start", {
      start: async () => {
        clock += 101;
        return DONE_STEP;
      },
      step: async () => DONE_STEP,
    });
    await expect(engine.start("p1", "slow-start", {}, makeContextFactory()))
      .rejects.toMatchObject({ status: 410, code: "flow_run_expired" });
    expect(completions).toEqual([]);
  });

  it("discards a step result when the run expires while the handler awaits", async () => {
    let clock = 1_000_000;
    const engine = createEngine({ ttlMs: 1_000, now: () => clock });
    const entered = deferred<void>();
    const gate = deferred<ConfigFlowStep>();
    engine.register("p1", "form-flow", {
      start: async () => FORM_STEP,
      step: async () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const started = await engine.start(
      "p1",
      "form-flow",
      {},
      makeContextFactory(),
    );

    const stepPromise = engine.step(
      "p1",
      "form-flow",
      started.runId,
      { stepId: "form" },
      makeContextFactory(),
    );
    const rejection = expect(stepPromise).rejects.toMatchObject({
      status: 410,
      code: "flow_run_expired",
    });
    await entered.promise;

    clock += 2_000;
    gate.resolve(DONE_STEP);
    await rejection;

    const snapshot = await engine.getRun(
      "p1",
      "form-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(snapshot.status).toBe("expired");
    expect(completions).toEqual([]);
  });

  it("keeps active runs and registrations intact when a plugin reload rolls back", async () => {
    const engine = createEngine();
    engine.register("p1", "form-flow", {
      start: async () => FORM_STEP,
      step: async () => DONE_STEP,
    });
    const started = await engine.start(
      "p1",
      "form-flow",
      {},
      makeContextFactory(),
    );

    expect(() =>
      engine.replacePlugin("p1", () => {
        throw new Error("reload failed");
      }),
    ).toThrow("reload failed");
    expect(engine.get("p1", "form-flow")).toBeDefined();

    // The rollback leaves the run active: it can still complete normally.
    const stepped = await engine.step(
      "p1",
      "form-flow",
      started.runId,
      { stepId: "form" },
      makeContextFactory(),
    );
    expect(stepped.status).toBe("completed");
    expect(completions).toEqual([started.runId]);
  });

  it("keeps cancelled runs cancelled for explicit cancellation and rejects later steps", async () => {
    const engine = createEngine();
    let cancelHookCalls = 0;
    engine.register("p1", "form-flow", {
      start: async () => FORM_STEP,
      step: async () => DONE_STEP,
      cancel: () => {
        cancelHookCalls += 1;
      },
    });
    const started = await engine.start(
      "p1",
      "form-flow",
      {},
      makeContextFactory(),
    );

    const cancelled = await engine.cancel(
      "p1",
      "form-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(cancelled.status).toBe("cancelled");
    expect(cancelHookCalls).toBe(1);

    await expect(
      engine.step(
        "p1",
        "form-flow",
        started.runId,
        { stepId: "form" },
        makeContextFactory(),
      ),
    ).rejects.toMatchObject({ status: 409, code: "flow_run_not_active" });

    const snapshot = await engine.getRun(
      "p1",
      "form-flow",
      started.runId,
      makeContextFactory(),
    );
    expect(snapshot.status).toBe("cancelled");
    expect(completions).toEqual([]);
  });
});
