# Covel V3

A very small kernel plus plugins that can be replaced at any time. For now it is played in the command line: a model tells the story, rules decide the fights.

You need Node 26 and pnpm.

```sh
pnpm install
export COVEL_MODEL_URL=...   # an OpenAI-compatible address ending in /v1
export COVEL_MODEL_KEY=...
export COVEL_MODEL=...
node cli/play.ts
```

Type what you say or do. When numbered options appear, enter a number. `/undo` goes back, `/retry` tries again, `/quit` leaves.
Saves are in `~/.covel-v3/games`; use the same `--game` name to go on later, or `--new` to start another one. Without a model you get fixed answers to try the program.

## Languages

The program follows your system language; choose another with `--language ja`. A story is written in the language it was started in. Buttons, fight messages and hints use the language you choose now, and you can change that at any time.

Adding a language to a plugin needs no code. Next to `en/` in its `texts/` folder, make a folder named after the language tag, such as `fr` or `pt-BR`, and translate the texts in it. Whatever is missing is shown in English.

## Your own world

Copy `worlds/mist-harbour/`, change it, then run `node cli/play.ts --world <folder> --game <new name>`.

The development design is in [dev/design.md](dev/design.md).
