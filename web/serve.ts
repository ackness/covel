import { parseArgs } from "node:util";
import { createProgram, programOptions } from "../cli/program.ts";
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

// To play from elsewhere, put a tunnel in front and set a password; it is not an option, or every process list would show it.
const program = args.public ? undefined : await createProgram(args);
const server = args.public
  ? createWeb({
      public: await createPublicVisitors({ worlds: args.worlds, themes: args.themes, trustProxy: args["trust-proxy"], allowedModels }),
      password: process.env.COVEL_PASSWORD,
    })
  : createWeb({ ...program!, password: process.env.COVEL_PASSWORD });
const stop = () => {
  server.close(() => void Promise.resolve(program?.close()).finally(() => process.exit(0)));
  server.closeAllConnections?.();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
server.listen(port, args.host, () => console.log(`http://${args.host === "127.0.0.1" ? "localhost" : args.host}:${port}`));
