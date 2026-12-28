import { join } from "node:path";

/** Test fixture worlds kept outside shipped `worlds/` so production bundles only ship official worlds. */
export const fixtureWorlds = join(import.meta.dirname, "fixtures");
export const mistHarbourFolder = join(fixtureWorlds, "mist-harbour");
