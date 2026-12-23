/** Shows a turn in the terminal: its replies and its story, while they are written when the terminal can. */
import type { PlainLanguage, TurnProgress } from "@covel/core";
import type { StorySaid } from "./log-records.js";
import type { PlayIO } from "./play.js";

type Reply = StorySaid & { readonly name: string };

export interface TurnDisplay {
  /** Missing when the terminal cannot show text piece by piece. */
  readonly onProgress?: (progress: TurnProgress) => void;
  /** Shows what a finished turn told, except for what is on the screen already. */
  finish(replies: readonly Reply[], story: string): void;
  /** Ends the line of a story that breaks off. */
  stop(): void;
}

export function turnDisplay(io: PlayIO, lang: PlainLanguage): TurnDisplay {
  const replies = new Set<string>();
  /** How much of the story is on the screen, without a line end after it. */
  let shown = "";
  let begun = false;

  const stop = () => {
    if (shown) io.stream?.("\n");
    shown = "";
  };
  const showReply = ({ character, name, text }: Reply) => {
    if (replies.has(character)) return;
    stop();
    replies.add(character);
    begun = true;
    io.write(lang === "zh" ? `${name}：${text}` : `${name}: ${text}`);
  };
  const showStory = (text: string) => {
    if (text === shown) return;
    if (!text.startsWith(shown)) stop();
    if (!shown && begun) io.write("");
    begun = true;
    const more = text.slice(shown.length);
    if (io.stream) io.stream(more);
    else io.write(more);
    shown = text;
  };

  return {
    ...(io.stream
      ? {
          onProgress: (p: TurnProgress) =>
            p.type === "said" ? showReply(p) : showStory(p.text),
        }
      : {}),
    finish(said, story) {
      for (const reply of said) showReply(reply);
      showStory(story);
      stop();
    },
    stop,
  };
}
