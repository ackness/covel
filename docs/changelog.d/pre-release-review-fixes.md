### Fixed

- **A bonus in the dice notation no longer decides criticals.** With `dice: 2d6+1`, a natural 11 is no longer a critical success, and a natural 2 can be a critical failure again; the bonus still counts toward the total.
- **Encounter refuses foe ids like `toString`.** A `combat.round` receipt that starts a fight with a name on `Object.prototype` is sent back as an unknown foe instead of creating a foe without hit points.
- **Public trial: a browser-made world survives a server restart.** Continuing a save whose world exists only in the browser mirrors the world to the server again before the session is recreated.
- **Stage reader keys work after a click.** Clicking the reader box no longer stops ←/→, PageUp/PageDown and Esc from paging the story.
- **The server-down overlay answers clicks while a dialog is open,** and Esc in a field of a floating plugin window no longer closes the window.
- **Static files revalidate cleanly behind caches.** 304 answers drop `Content-Length` and `Content-Encoding`, compressible files carry `Vary: Accept-Encoding`, and media and gallery files answer 304 to the weak ETag gzip hands back to the browser.
- **A fight no longer locks out the other characters once its character has left the world.** Encounter drops a fight whose character is gone, so the acting character can rest, heal and start a new fight again.
- **Lantern Barrow's checks match its rules.** Ability checks keep no criticals, so the three costs that waited for a critical failure (snuffed torch, noisy misstep, sharp words) now follow a plain failure, and the extreme DC is 22 instead of an unreachable 25.
- **Dice schemas reject notation the runtime would ignore.** `check.system`, encounter foe damage and rules dice now refuse zero dice, one-sided dice, `kh0` and oversized bonuses at validation time.
