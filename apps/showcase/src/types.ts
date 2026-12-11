import type { Copy } from "./copy";

export interface Ctx {
  /** Every visible string, in the film's language. */
  copy: Copy;
  /** 0 disables ambient drift (Ken Burns, orbit, breathing) — keeps GIF frames compressible. */
  ambient: number;
  asset(name: string): string;
}

export interface Scene {
  id: string;
  /** Native length in seconds; neighbours overlap by OVERLAP. */
  dur: number;
  root: HTMLElement;
  /** Shows the corner brand mark while this scene is on screen. */
  brand?: boolean;
  /** Scene animates its own entrance instead of the default cross-dissolve. */
  customEnter?: boolean;
  update(t: number): void;
}

export type SceneFactory = (ctx: Ctx) => Scene;
