/**
 * The sha256 hashes of every inline script in the prebuilt app shell pages, as space-separated
 * base64 values without quotes. The value here is a placeholder: after `next build`,
 * scripts/injectShellScriptHashes.mjs writes the real hashes over it in the compiled server output
 * (both `.next` and the standalone copy), and fails the build if it finds nothing to replace. Only
 * `next dev` ever sees the placeholder, and proxy.ts sends no hash-based policy there.
 *
 * Nothing may compare against this value: the compiler could evaluate the comparison at build
 * time, before the hashes are written.
 */
export const SHELL_SCRIPT_HASHES: string = '__B4M_SHELL_SCRIPT_HASHES__';

/** Turns the space-separated hashes into CSP hash sources (`'sha256-...'`). */
export function shellScriptHashSources(hashes: string): string {
  return hashes
    .split(/\s+/)
    .filter(Boolean)
    .map(hash => `'sha256-${hash}'`)
    .join(' ');
}
