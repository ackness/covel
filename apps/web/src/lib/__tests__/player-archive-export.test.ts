import { afterEach, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { RemoteDataService } from "@/services/data-service/remote.js";
import { storeSessionToken } from "@/services/session-credentials.js";
import { clearSessionCredentialFixtures } from "../../test/session-credentials.js";
import { exportPlayerArchive } from "../player-archive-export.js";

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/confirm-channel.js", () => ({ requestConfirm: mocks.confirm }));
vi.mock("@/lib/toast-channel.js", () => ({ emitToast: mocks.toast }));
vi.mock("@/services/data-service.js", () => ({
  getDataService: () => new RemoteDataService(),
}));

const at = "2026-03-17T01:02:03.000Z";
const archive = {
  format: "covel-player-archive",
  schemaVersion: 1,
  exportedAt: at,
  session: {
    id: "save",
    phase: "playing",
    status: "active",
    locale: "en-US",
    activePlugins: [],
    completedPlayerTurns: 0,
    createdAt: at,
    updatedAt: at,
    metadata: { saveName: "Voyage" },
  },
  world: null,
  characters: [],
  messages: [],
  playerInputs: [],
  turns: [],
  completedPlayerTurns: [],
  pluginState: [],
};

function mockDownload() {
  const objectUrl = vi.fn<(blob: Blob) => string>(() => "blob:archive");
  const click = vi
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {});
  vi.stubGlobal(
    "URL",
    Object.assign(class extends URL {}, {
      createObjectURL: objectUrl,
      revokeObjectURL: vi.fn(),
    }),
  );
  return { objectUrl, click };
}

function readBlob(blob: Blob): Promise<string> {
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blob);
  });
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  await clearSessionCredentialFixtures();
});

it("uses the owner token and downloads the validated JSON even if a save has no messages", async () => {
  const { click, objectUrl } = mockDownload();
  await storeSessionToken("save", "owner-test-token");
  const fetchArchive = vi
    .fn<(input: string, init?: RequestInit) => Promise<Response>>()
    .mockImplementation(async () => Response.json(archive));
  vi.stubGlobal("fetch", fetchArchive);
  mocks.confirm.mockResolvedValue(true);

  await exportPlayerArchive(i18n.t, "save");
  expect(mocks.confirm).toHaveBeenCalledWith(
    expect.objectContaining({ message: i18n.t("session.exportWarning") }),
  );
  expect(fetchArchive).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/\/api\/sessions\/save\/archive$/),
    expect.anything(),
  );
  expect(
    new Headers(fetchArchive.mock.calls[0]?.[1]?.headers).get(
      "X-Session-Token",
    ),
  ).toBe("owner-test-token");
  const blob = objectUrl.mock.calls[0]?.[0];
  expect(blob?.type).toBe("application/json");
  expect(JSON.parse(await readBlob(blob!))).toEqual(archive);
  expect(click.mock.contexts[0]).toMatchObject({
    download: "covel-archive.json",
  });
  expect(mocks.toast).toHaveBeenCalledWith(
    "success",
    i18n.t("session.exportSuccess"),
  );
});

it.each([
  [
    "failed HTTP read",
    () => Response.json({ error: "private error detail" }, { status: 500 }),
  ],
  [
    "incomplete response",
    () => Response.json({ ...archive, messages: undefined }),
  ],
  [
    "unexpected format version",
    () => Response.json({ ...archive, schemaVersion: 2 }),
  ],
])("does not download after a %s", async (_scenario, response) => {
  const { click, objectUrl } = mockDownload();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async () => response()),
  );
  mocks.confirm.mockResolvedValue(true);
  await exportPlayerArchive(i18n.t, "save");
  expect(objectUrl).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
    "error",
    i18n.t("session.exportFailed"),
  );
});

it("does not read or download when the player cancels the sharing warning", async () => {
  const { click } = mockDownload();
  const fetchArchive = vi.fn();
  vi.stubGlobal("fetch", fetchArchive);
  mocks.confirm.mockResolvedValue(false);
  await exportPlayerArchive(i18n.t, "save");
  expect(fetchArchive).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
});
