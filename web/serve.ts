import { parseArgs } from "node:util";
import { createProgram, programOptions } from "../cli/program.ts";
import { createWeb } from "./server.ts";

const { values: args } = parseArgs({
  options: {
    ...programOptions,
    port: { type: "string", default: "3300" },
    worlds: { type: "string" },
    themes: { type: "string" },
  },
});

// To play from elsewhere, put a tunnel in front and set a password; it is not an option, or every process list would show it.
const server = createWeb({ ...await createProgram(args), password: process.env.COVEL_PASSWORD });
server.listen(Number(args.port), "127.0.0.1", () => console.log(`http://localhost:${args.port}`));
