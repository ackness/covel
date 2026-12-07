### Changed

- **Starting or continuing a game on the public trial transfers less data.** The browser checks whether the server already has its save before uploading it, and no longer sends the shared world's contents with the save. After a server restart it still restores the full session from browser storage. See the [checkpoint exchange](../en/reference/api.md).
