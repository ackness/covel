import { parseArgs } from "node:util";
import { createProgram, programOptions } from "../cli/program.ts";
import { createWeb } from "./server.ts";
import { createPublicVisitors } from "./visitors.ts";

const { values: args } = parseArgs({
  options: {
    ...programOptions,
    port: { type: "string", default: "3300" },
    worlds: { type: "string" },
    themes: { type: "string" },
    public: { type: "boolean", default: false },
    "trust-proxy": { type: "boolean", default: false },
    "allow-model": { type: "string", multiple: true },
  },
});

const allowedModels = [...(args["allow-model"] ?? []), ...(process.env.COVEL_PUBLIC_MODEL_ORIGINS ? [process.env.COVEL_PUBLIC_MODEL_ORIGINS] : [])];

// To play from elsewhere, put a tunnel in front and set a password; it is not an option, or every process list would show it.
const server = args.public
  ? createWeb({
      public: await createPublicVisitors({ worlds: args.worlds, themes: args.themes, trustProxy: args["trust-proxy"], allowedModels }),
      password: process.env.COVEL_PASSWORD,
    })
  : createWeb({ ...await createProgram(args), password: process.env.COVEL_PASSWORD });
server.listen(Number(args.port), "127.0.0.1", () => console.log(`http://localhost:${args.port}`));
