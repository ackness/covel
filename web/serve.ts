import { parseArgs } from "node:util";
import { createProgram, programOptions, worldsFolder } from "../cli/program.ts";
import { createWeb, themesFolder } from "./server.ts";

const { values: args } = parseArgs({
  options: {
    ...programOptions,
    port: { type: "string", default: "3300" },
    worlds: { type: "string", default: worldsFolder },
    themes: { type: "string", default: themesFolder },
  },
});

// To play from elsewhere, put a tunnel in front and set a password; it is not an option, or every process list would show it.
const server = createWeb({ ...createProgram(args), worlds: args.worlds, themes: args.themes, password: process.env.COVEL_PASSWORD });
server.listen(Number(args.port), "127.0.0.1", () => console.log(`http://localhost:${args.port}`));
