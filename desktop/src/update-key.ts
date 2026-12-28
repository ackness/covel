/**
 * Embedded Ed25519 SPKI PEM public key used to verify signed GitHub incremental runtime manifests.
 * Empty until a release signing keypair is provisioned via `pnpm --dir desktop run runtime:keygen`
 * (or injected during CI desktop builds from repository variable `COVEL_UPDATE_PUBLIC_KEY`).
 * When empty, update checks still notify users of new GitHub Releases while incremental code apply stays fail-closed.
 */
export const EMBEDDED_UPDATE_PUBLIC_KEY = "";
