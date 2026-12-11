### Changed

- **A hosted instance loads in about a third of the time on a slow link.** The web build ships Brotli and gzip copies of its scripts and styles, and the server sends them to browsers that accept them; API answers are gzipped (event streams and model-relay streams excepted). Hashed files under `/assets/` are cached for a year, and the page and other files answer 304 when unchanged. Measured on a 1.6 Mbit/s link against a 0.1-CPU server: the world list appears after 6.8 s instead of 20.2 s and moves 1.0 MB instead of 3.6 MB.
- **The Chinese title face downloads only the characters a page shows.** ZCOOL XiaoWei now comes from `@fontsource/zcool-xiaowei` in about 90 unicode-range slices instead of one 2.2 MB file. See [theme packages](../reference/theme-packages.md).
