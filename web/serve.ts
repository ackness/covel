import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { toFailure, translate } from "#kernel";
import { createProgram, programOptions } from "../cli/program.ts";
import { readTexts } from "../cli/texts.ts";
import { createWeb } from "./server.ts";
import { createPublicVisitors } from "./visitors.ts";

const { values: args } = parseArgs({
  options: {
    ...programOptions,
    port: { type: "string", default: process.env.PORT || "3300" },
    host: { type: "string", default: process.env.COVEL_HOST || "127.0.0.1" },
    worlds: { type: "string" },
    themes: { type: "string" },
    public: { type: "boolean", default: false },
    "trust-proxy": { type: "boolean", default: false },
    "allow-model": { type: "string", multiple: true },
  },
});

const port = Number(args.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${args.port}`);
const allowedModels = [...(args["allow-model"] ?? []), ...(process.env.COVEL_PUBLIC_MODEL_ORIGINS ? [process.env.COVEL_PUBLIC_MODEL_ORIGINS] : [])];

let program: Awaited<ReturnType<typeof createProgram>> | undefined;
if (!args.public) {
  try {
    program = await createProgram(args);
  } catch (error) {
    if (toFailure(error).code === "v1_save") {
      const texts = readTexts(resolve(import.meta.dirname, "../cli/texts"));
      const lang = Intl.DateTimeFormat().resolvedOptions().locale;
      console.error(translate(texts, lang, "v1_save") ?? toFailure(error).message);
      process.exit(1);
    }
    throw error;
  }
}

// To play from elsewhere, put a tunnel in front and set a password; it is not an option, or every process list would show it.
const server = args.public
  ? createWeb({
      public: await createPublicVisitors({ worlds: args.worlds, themes: args.themes, trustProxy: args["trust-proxy"], allowedModels }),
      password: process.env.COVEL_PASSWORD,
    })
  : createWeb({ ...program!, password: process.env.COVEL_PASSWORD });
server.listen(port, args.host, () => console.log(`http://${args.host === "127.0.0.1" ? "localhost" : args.host}:${port}`));

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref();
  server.close(() => {
    void (program?.close() ?? Promise.resolve()).finally(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
if (process.env.COVEL_EXIT_ON_STDIN_EOF === "1") { process.stdin.resume(); process.stdin.once("end", shutdown); }
