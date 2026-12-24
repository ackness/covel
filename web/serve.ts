import { parseArgs } from "node:util";
import { createProgram, gamesFolder, worldsFolder } from "../cli/program.ts";
import { createWeb } from "./server.ts";

const { values: args } = parseArgs({
  options: {
    port: { type: "string", default: "3300" },
    dir: { type: "string", default: gamesFolder },
    worlds: { type: "string", default: worldsFolder },
    /** Another host name it may be reached under, such as that of a tunnel. There is no login: whoever can open it can play. */
    host: { type: "string", multiple: true, default: [] },
    debug: { type: "string" },
  },
});

const server = createWeb({
  kernel: createProgram({ games: args.dir, debug: args.debug }),
  worlds: args.worlds,
  hosts: ["localhost", "127.0.0.1", ...args.host],
});
server.listen(Number(args.port), "127.0.0.1", () => console.log(`http://localhost:${args.port}`));
