import {
  submittedOutput,
  completedBusinessOutput,
} from "../helpers/output-submission.js";
import { closeTestApi } from "../helpers/close-api.js";
import { mkdtemp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LLMAdapter } from "@covel/runtime";
import { createMemoryStore } from "@covel/store/memory";
import {
  bootstrapApi,
  type ApiBootstrapResult,
} from "../../src/routes/api/bootstrap.js";
import { buildUiSpecsResponse } from "../../src/routes/misc-api/ui-specs.js";
import { buildThirdPartyPluginZip } from "../helpers/third-party-package.js";

const pluginId = "lifecycle-probe";
const providerPluginId = "service-provider-probe";
const providerRoot = fileURLToPath(
  new URL(
    "../../../../tests/third-party/service-provider-probe/",
    import.meta.url,
  ),
);
const sessionId = "fixture-session";
const token = "synthetic-install-token";
const auth = { Authorization: `Bearer ${token}` };
const sessionPath = `/api/sessions/${sessionId}`;

describe("standalone third-party plugin ZIP lifecycle", () => {
  let root: string;
  let builtinDir: string;
  let userDir: string;
  let boot: ApiBootstrapResult;
  let zip: Buffer;
  let store: ReturnType<typeof createMemoryStore>;
  const generate = vi.fn<LLMAdapter["generate"]>(async ({ messages }) => {
    if (completedBusinessOutput(messages, "lifecycle-probe-record"))
      return submittedOutput({});
    return {
      content: null,
      toolCalls: [
        {
          id: "fixture-tool-call",
          name: "lifecycle-probe-record",
          arguments: JSON.stringify({
            key: "agent",
            text: "Agent fixture record",
          }),
        },
      ],
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
    };
  });

  async function restart() {
    await closeTestApi(boot);
    boot = await bootstrapApi({
      pluginsDir: builtinDir,
      pluginsDirs: [builtinDir, userDir],
      store,
      storeBackend: "memory",
      llmAdapter: { generate },
      // Queued background jobs may run on the server's (mock) adapter.
      canRunRuntimeJobWithServerServices: () => true,
    });
  }

  async function installPackage(
    packageZip: Buffer,
    filename: string,
    headers: Record<string, string> = auth,
  ) {
    const body = new FormData();
    body.append(
      "file",
      new Blob([new Uint8Array(packageZip)], { type: "application/zip" }),
      filename,
    );
    return boot.app.request("/api/install/plugin", {
      method: "POST",
      headers,
      body,
    });
  }

  const install = (headers: Record<string, string> = auth) =>
    installPackage(zip, "probe.zip", headers);

  async function request(
    url: string,
    method: string,
    body?: unknown,
    headers = {},
  ) {
    return boot.app.request(url, {
      method,
      headers: { ...auth, "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function allow(response: Response) {
    expect(response.status).toBe(202);
    const pending = await response.json();
    expect(pending.status).toBe("approval-required");
    const decision = await request(
      `/api/approvals/${pending.approvalId}/decision`,
      "POST",
      {
        decision: "allow",
        scope: "session",
      },
    );
    expect(decision.status, JSON.stringify(await decision.json())).toBe(200);
  }

  async function enable(id = pluginId) {
    const url = `${sessionPath}/plugins/${id}`;
    await allow(await request(url, "PUT"));
    expect((await request(url, "PUT")).status).toBe(200);
  }

  async function approvedRpc(body: unknown, headers = {}) {
    const send = () =>
      request(`${sessionPath}/plugin-rpc`, "POST", body, headers);
    const first = await send();
    const pending = await first.clone().json();
    if (pending.status !== "approval-required") return first;
    await allow(first);
    return send();
  }

  const runtimeBody = (name: string, payload = {}) => ({
    kind: "runtime",
    pluginId,
    runtimeId: `${pluginId}/${name}`,
    payload,
  });

  async function readNote(key: string) {
    const res = await request(
      `${sessionPath}/plugin-data/${pluginId}/notes/${key}`,
      "GET",
    );
    expect(res.status).toBe(200);
    return (await res.json()).value;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "covel-third-party-"));
    builtinDir = path.join(root, "builtin");
    userDir = path.join(root, "user");
    await mkdir(builtinDir);
    await mkdir(userDir);
    vi.stubEnv("COVEL_USER_PLUGINS_DIR", userDir);
    vi.stubEnv("COVEL_DESKTOP_REST_TOKEN", token);
    vi.stubEnv("NODE_ENV", "production");
    generate.mockClear();
    store = createMemoryStore();
    const now = new Date().toISOString();
    await store.createSession({
      id: sessionId,
      phase: "playing",
      setupRuntimes: {},
      seats: [
        { id: "main", controller: "human", role: "player", characters: "auto" },
      ],
      status: "active",
      completedPlayerTurns: 0,
      activePlugins: [],
      locale: "en-US",
      metadata: {
        approvalScopeNonce: crypto.randomUUID(),
        sessionIncarnationNonce: crypto.randomUUID(),
      },
      createdAt: now,
      updatedAt: now,
    });
    zip = await buildThirdPartyPluginZip();
    await restart();
  });

  afterEach(async () => {
    await closeTestApi(boot);
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("installs, approves, exercises capabilities, disables, uninstalls and reinstalls", async () => {
    expect((await install({})).status).toBe(401);
    const installed = await install();
    expect(
      installed.status,
      JSON.stringify(await installed.clone().json()),
    ).toBe(201);
    expect(await installed.json()).toMatchObject({
      id: pluginId,
      restartRequired: true,
    });
    expect(boot.registry.get(pluginId)).toBeUndefined();
    const original = await readFile(
      path.join(userDir, pluginId, "server/index.js"),
      "utf8",
    );
    const duplicate = await install();
    expect(duplicate.status).toBe(409);
    expect(await readdir(userDir)).toEqual([pluginId]);
    expect(
      await readFile(path.join(userDir, pluginId, "server/index.js"), "utf8"),
    ).toBe(original);

    await restart();
    const entry = boot.registry.get(pluginId);
    expect(entry?.source).toBe("community");
    expect(entry?.status).toBe("registered");
    expect(entry?.manifests).toHaveLength(5);
    const details = await request(`/api/plugins/${pluginId}`, "GET");
    expect(details.status).toBe(200);
    expect(await details.text()).toContain("voice");
    await enable();

    const ui = await buildUiSpecsResponse({
      registry: boot.registry,
      store: boot.store,
      sessionId,
    });
    expect(ui.right).toEqual([expect.objectContaining({ pluginId })]);
    expect(JSON.stringify(ui)).toContain("lifecycle-probe-panel");
    expect(JSON.stringify(ui.message)).toContain("lifecycle-probe-cards");
    const headers = {
      "X-Plugin-User-Settings": Buffer.from(
        JSON.stringify({
          [pluginId]: { label: "override", count: 3, voice: "detailed" },
        }),
      ).toString("base64"),
    };
    const note = await approvedRpc(runtimeBody("note"), headers);
    expect(note.status, JSON.stringify(await note.clone().json())).toBe(200);
    expect(await readNote("note")).toMatchObject({
      kind: "note",
      label: "override",
      count: 3,
    });
    expect(generate).not.toHaveBeenCalled();

    const agent = await approvedRpc(runtimeBody("agent"), headers);
    expect(agent.status, JSON.stringify(await agent.clone().json())).toBe(200);
    expect(await readNote("agent")).toMatchObject({
      kind: "agent",
      text: "Agent fixture record",
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(generate.mock.calls[0]?.[0].messages)).toContain(
      "Test style: detailed",
    );
    expect(
      generate.mock.calls[0]?.[0].tools?.map((tool) => tool.name),
    ).toContain("lifecycle-probe-record");

    // A 202 acknowledges enqueue, not completion. Subscribe before sending so
    // both a fast completion and one delayed by other suites are observable.
    const terminal = Promise.withResolvers<Readonly<Record<string, unknown>>>();
    const unsubscribe = boot.eventBus.onEmit(
      ({ sessionId: id, type, payload }) => {
        if (
          id === sessionId &&
          type === "job-status.updated" &&
          payload.pluginId === pluginId &&
          payload.runtimeId === `${pluginId}/background` &&
          (payload.state === "succeeded" ||
            payload.state === "failed" ||
            payload.state === "cancelled")
        )
          terminal.resolve(payload);
      },
    );
    try {
      const background = await approvedRpc(runtimeBody("background"));
      expect(background.status).toBe(202);
      const accepted = await background.json();
      expect(accepted).toMatchObject({
        status: "accepted",
        jobId: expect.any(String),
      });
      expect(await terminal.promise).toMatchObject({
        jobId: accepted.jobId,
        state: "succeeded",
      });
      expect(
        await boot.store.getPluginData(
          sessionId,
          pluginId,
          "_runtime_jobs",
          accepted.jobId,
        ),
      ).toMatchObject({ value: { status: "succeeded" } });
    } finally {
      unsubscribe();
    }
    expect(await readNote("background")).toMatchObject({ kind: "background" });

    const status = await approvedRpc({
      kind: "action",
      pluginId,
      action: "probe-status",
      payload: {},
    });
    expect(status.status, JSON.stringify(await status.clone().json())).toBe(
      200,
    );
    const statusBody = await status.json();
    expect(statusBody).toMatchObject({
      result: { pluginId, hookStarts: expect.any(Number) },
    });
    expect(statusBody.result.hookStarts).toBeGreaterThanOrEqual(3);

    const failed = await approvedRpc(
      runtimeBody("note", { key: "rollback", fail: true }),
    );
    expect(failed.status).toBe(200);
    expect(await failed.json()).toMatchObject({
      runtimeResults: [expect.objectContaining({ status: "failed" })],
    });
    expect(
      await boot.store.getPluginData(sessionId, pluginId, "notes", "rollback"),
    ).toBeNull();
    expect(await readNote("note")).toMatchObject({ label: "override" });

    expect(
      (await request(`${sessionPath}/plugins/${pluginId}`, "DELETE")).status,
    ).toBe(200);
    expect(
      (await request(`${sessionPath}/plugin-rpc`, "POST", runtimeBody("note")))
        .status,
    ).toBe(404);
    expect(
      (
        await buildUiSpecsResponse({
          registry: boot.registry,
          store: boot.store,
          sessionId,
        })
      ).right,
    ).toEqual([]);
    await enable();
    expect(
      (await request(`${sessionPath}/plugin-rpc`, "POST", runtimeBody("note")))
        .status,
    ).toBe(202);

    const removed = await request(`/api/plugins/${pluginId}`, "DELETE");
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ restartRequired: true });
    expect(await readdir(userDir)).toEqual([]);
    await restart();
    expect(boot.registry.get(pluginId)).toBeUndefined();
    expect(
      (await request(`${sessionPath}/plugin-rpc`, "POST", runtimeBody("note")))
        .status,
    ).toBe(404);
    expect(
      await store.getPluginData(sessionId, pluginId, "notes", "note"),
    ).toMatchObject({ value: { label: "override" } });
    expect((await request(`/api/plugins/${pluginId}`, "DELETE")).status).toBe(
      404,
    );

    expect((await install()).status).toBe(201);
    await restart();
    expect(boot.registry.get(pluginId)?.source).toBe("community");
    await enable();
    expect(await readNote("note")).toMatchObject({ label: "override" });
  });

  it("composes a panel, command, data and another plugin's service outside dialogue turns", async () => {
    expect((await install()).status).toBe(201);
    const providerZip = await buildThirdPartyPluginZip(providerRoot);
    expect(
      (await installPackage(providerZip, "service-provider-probe.zip")).status,
    ).toBe(201);
    await restart();
    expect(boot.registry.get(providerPluginId)?.manifests).toHaveLength(0);
    const before = await request(`${sessionPath}/plugin-diagnostics`, "GET");
    expect(before.status).toBe(200);
    expect(before.headers.get("Cache-Control")).toBe("no-store");
    expect(await before.json()).toMatchObject({
      plugins: expect.arrayContaining([
        expect.objectContaining({
          pluginId: providerPluginId,
          executionMode: "code" as const,
          hostState: "installed",
          sessionState: "inactive",
          serverCodeApproved: false,
          registrations: {
            tools: [],
            hooks: [],
            actions: [],
            services: [],
            extensions: [],
          },
        }),
      ]),
      calls: [],
    });
    expect(
      (await boot.app.request(`${sessionPath}/plugin-diagnostics`)).status,
    ).toBe(401);
    expect(
      (
        await request(
          `${sessionPath}/plugin-diagnostics?pluginId=missing`,
          "GET",
        )
      ).status,
    ).toBe(404);
    expect(
      (await request(`${sessionPath}/plugin-diagnostics?extra=1`, "GET"))
        .status,
    ).toBe(400);
    expect(
      (await request("/api/sessions/missing/plugin-diagnostics", "GET")).status,
    ).toBe(404);
    for (const input of ["/plugins", `/plugins ${providerPluginId}`]) {
      const command = await request(`${sessionPath}/plugin-rpc`, "POST", {
        kind: "command",
        commandId: "framework:plugins",
        input,
      });
      expect(command.status, await command.clone().text()).toBe(200);
      const expected =
        input === "/plugins" ? {} : { pluginId: providerPluginId };
      expect((await command.json()).result.clientAction).toEqual({
        type: "open-plugin-diagnostics",
        ...expected,
      });
    }
    expect(
      (
        await request(`${sessionPath}/plugin-rpc`, "POST", {
          kind: "command",
          commandId: "framework:plugins",
          input: "/plugins missing",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(`${sessionPath}/plugin-rpc`, "POST", {
          kind: "action",
          pluginId: "framework",
          action: "slash-plugins",
          payload: {},
        })
      ).status,
    ).toBe(400);
    expect(generate).not.toHaveBeenCalled();
    await enable();

    const ui = await buildUiSpecsResponse({
      registry: boot.registry,
      store: boot.store,
      sessionId,
    });
    const panel = ui.right.find((item) => item.pluginId === pluginId);
    expect(JSON.stringify(panel)).toContain('"action":"invokeCommand"');
    expect(JSON.stringify(panel)).toContain('"namespace":"notes"');
    const directory = await request(`${sessionPath}/plugins`, "GET");
    expect((await directory.json()).commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: `${pluginId}:probe`, name: "probe" }),
      ]),
    );
    const command = await approvedRpc({
      kind: "command",
      commandId: `${pluginId}:probe`,
      args: {},
    });
    expect(command.status, JSON.stringify(await command.clone().json())).toBe(
      200,
    );
    expect(await command.json()).toMatchObject({
      result: {
        ok: true,
        message: expect.stringContaining("Probe status:"),
        pluginId,
        hookStarts: expect.any(Number),
      },
    });

    const unavailable = await approvedRpc(
      runtimeBody("note", {
        key: "unavailable",
        text: "Before provider activation",
        providerPluginId,
      }),
    );
    expect(unavailable.status).toBe(200);
    expect(await unavailable.json()).toMatchObject({
      runtimeResults: [expect.objectContaining({ status: "failed" })],
    });
    expect(
      await store.getPluginData(sessionId, pluginId, "notes", "unavailable"),
    ).toBeNull();

    await enable(providerPluginId);
    const composed = await approvedRpc(
      runtimeBody("note", {
        key: "composed",
        text: "Service result",
        providerPluginId,
      }),
    );
    expect(composed.status, JSON.stringify(await composed.clone().json())).toBe(
      200,
    );
    expect(await composed.json()).toMatchObject({
      runtimeResults: [expect.objectContaining({ status: "success" })],
    });
    expect(await readNote("composed")).toMatchObject({
      text: "[formatted] Service result",
    });
    const diagnostics = await request(
      `${sessionPath}/plugin-diagnostics?pluginId=${providerPluginId}`,
      "GET",
    );
    const snapshot = await diagnostics.json();
    expect(snapshot).toMatchObject({
      sessionId,
      plugins: [
        {
          pluginId: providerPluginId,
          executionMode: "code" as const,
          hostState: "loaded",
          sessionState: "active",
          serverCodeApproved: true,
          runtimeIds: [],
          registrations: {
            services: [
              { name: "format-note", contract: "probe.note-format@1" },
            ],
          },
        },
      ],
      calls: [
        expect.objectContaining({
          callerPluginId: pluginId,
          providerPluginId,
          name: "format-note",
          outcome: "success",
          runtimeId: `${pluginId}/note`,
          turnId: expect.any(String),
        }),
      ],
      history: { scope: "process", limit: 100 },
    });
    expect(JSON.stringify(snapshot)).not.toContain("Service result");
    expect(JSON.stringify(snapshot)).not.toContain("diagnosticScope");
    const currentSession = await store.getSession(sessionId);
    expect(JSON.stringify(snapshot)).not.toContain(
      currentSession?.metadata?.sessionIncarnationNonce,
    );

    expect(
      (await request(`${sessionPath}/plugins/${providerPluginId}`, "DELETE"))
        .status,
    ).toBe(200);
    const disabled = await approvedRpc(
      runtimeBody("note", {
        key: "disabled",
        text: "After provider deactivation",
        providerPluginId,
      }),
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toMatchObject({
      runtimeResults: [expect.objectContaining({ status: "failed" })],
    });
    expect(
      await store.getPluginData(sessionId, pluginId, "notes", "disabled"),
    ).toBeNull();
    expect((await store.getSession(sessionId))?.completedPlayerTurns).toBe(0);
    expect(generate).not.toHaveBeenCalled();
  });
});
