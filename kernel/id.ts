// Without 0, 1, i, l and o, which are easy to mix up.
const CHARACTERS = "23456789abcdefghjkmnpqrstuvwxyz";

/**
 * An id such as "quest-k3f9" for everything a model or a person reads. Long random ids would cost
 * tokens in every request. It grows by one character each time it is already taken.
 */
export function shortId(word: string, taken: (id: string) => boolean = () => false, random = Math.random): string {
  for (let length = 4; ; length++) {
    const tail = Array.from({ length }, () => CHARACTERS[Math.floor(random() * CHARACTERS.length)]).join("");
    if (!taken(`${word}-${tail}`)) return `${word}-${tail}`;
  }
}
