import { fileURLToPath } from "node:url";
import base from "../../vitest.base.js";

export default {
  ...base,
  test: {
    ...base.test,
    setupFiles: [
      ...base.test.setupFiles,
      fileURLToPath(new URL("./tests/setup.ts", import.meta.url)),
    ],
  },
};
