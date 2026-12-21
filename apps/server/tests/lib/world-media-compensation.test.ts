import { expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMemoryMediaStore } from "@covel/store/memory";
import { createSqliteMediaStore } from "@covel/store/sqlite";
import { prepareAssets } from "../../src/world-data/v2-assets.js";
import { readWorldPackage } from "../../src/world-data/v2-reader.js";
import {
  finalizeWorldDataMediaRefs,
  releaseWorldDataMediaRefs,
} from "../../src/world-data/session-import/media-handling.js";
it.each(["memory", "sqlite"])(
  "%s isolates preparation pins and rejects a replaced file",
  async (backend) => {
    const root = await mkdtemp(join(tmpdir(), "media-"));
    const mediaStore =
      backend === "memory"
        ? createMemoryMediaStore()
        : createSqliteMediaStore(join(root, "media.db"), {
            mediaRoot: join(root, "blobs"),
          });
    try {
      const world = join(root, "test");
      await mkdir(join(world, "assets"), { recursive: true });
      await writeFile(
        join(world, "world.yaml"),
        "name: Test\nsummary: Test\ndefaultLocale: en-US",
      );
      await writeFile(join(world, "WORLD.md"), "Lore");
      for (const name of ["a", "b"])
        await writeFile(join(world, "assets", name + ".png"), name);
      const [a, b] = (await readWorldPackage(world)).publicContent.assets;
      const claims = new Map([[a!.id, { entry: a! }]]);
      const prepared = await prepareAssets(
        mediaStore,
        "test",
        [root],
        "one",
        claims,
      );
      const other = await prepareAssets(
        mediaStore,
        "test",
        [root],
        "two",
        claims,
      );
      await finalizeWorldDataMediaRefs({ mediaStore, refs: other });
      await releaseWorldDataMediaRefs({ mediaStore, refs: prepared });
      expect(await mediaStore.isReferencedBy(a!.sha256, "two")).toBe(true);
      await writeFile(join(world, b!.path), "c");
      claims.set(b!.id, { entry: b! });
      await expect(
        prepareAssets(mediaStore, "test", [root], "three", claims),
      ).rejects.toThrow("digest");
      expect((await mediaStore.listRefs()).map((row) => row.sessionId)).toEqual(
        ["two"],
      );
    } finally {
      await mediaStore.close?.();
      await rm(root, { recursive: true, force: true });
    }
  },
);
