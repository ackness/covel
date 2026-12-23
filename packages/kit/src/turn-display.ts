/** Shows a turn in the terminal: its replies and its story, while they are written when the terminal can. */
import type { PlainLanguage, TurnProgress } from "@covel/core";
import type { PlayIO } from "./play.js";

export interface TurnDisplay {
  /** Missing when the terminal cannot show text piece by piece. */
  readonly onProgress?: (progress: TurnProgress) => void;
  /** Shows what a finished turn told, except for what is on the screen already. */
  finish(
    replies: readonly { readonly name: string; readonly text: string }[],
    story: string,
  ): void;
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
  const showReply = (name: string, text: string) => {
    const line = lang === "zh" ? `${name}：${text}` : `${name}: ${text}`;
    if (replies.has(line)) return;
    stop();
    replies.add(line);
    begun = true;
    io.write(line);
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
            p.type === "said" ? showReply(p.name, p.text) : showStory(p.text),
        }
      : {}),
    finish(said, story) {
      for (const { name, text } of said) showReply(name, text);
      showStory(story);
      stop();
    },
    stop,
  };
}
