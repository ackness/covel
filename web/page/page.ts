import { openGame } from "./game.ts";
import { openHome } from "./home.ts";
import { openSettings } from "./settings/index.ts";
import { boot } from "./start.ts";

boot({ openHome, openGame, openSettings });
