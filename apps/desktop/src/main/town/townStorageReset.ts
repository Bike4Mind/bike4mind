import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * One origin serves every account, so before another account's page loads, a page of our own runs
 * there and empties the origin's storage. Electron's per-origin clearing
 * (`clearStorageData({ origin })`, `clearData({ origins })`) leaves a framed custom scheme's
 * storage in place, and clearing every origin would take the app's own preferences with it.
 */
export const RESET_SCRIPT_PATH = '/.reset.js';
export const RESET_DONE_PATH = '/.reset-done';

export const RESET_PAGE = `<!doctype html><meta charset="utf-8"><script src="${RESET_SCRIPT_PATH}"></script>`;

/** Goes on to the page only once everything is empty and main has heard so; a failure stays here. */
export const RESET_SCRIPT = `(async () => {
  localStorage.clear();
  sessionStorage.clear();
  for (const { name } of await indexedDB.databases()) {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = resolve;
      request.onerror = request.onblocked = reject;
    });
  }
  const done = await fetch('${RESET_DONE_PATH}');
  if (done.ok) location.replace('/');
})();
`;

/** Whose data the origin's storage holds: a hash of the account and server, kept across restarts. */
export class TownStorageOwner {
  constructor(private readonly file: string) {}

  async is(scope: string): Promise<boolean> {
    return (await readFile(this.file, 'utf8').catch(() => null)) === hashOf(scope);
  }

  async set(scope: string): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, hashOf(scope));
  }
}

const hashOf = (scope: string) => createHash('sha256').update(scope).digest('hex');
