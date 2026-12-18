import { type KeyObject, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A local-only ticket signing key for `pnpm dev` and `pnpm ticket`, created on first use under
 * apps/relay/.local/ (gitignored, 0600). It signs nothing outside this machine; real tickets come
 * from the backend's own key.
 */
const KEY_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '.local', 'dev-ticket-key.pem');

export const DEV_ENV = 'local';

export function loadDevKey(): { privateKey: KeyObject; publicKey: KeyObject; path: string } {
  if (!existsSync(KEY_PATH)) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    mkdirSync(dirname(KEY_PATH), { recursive: true, mode: 0o700 });
    writeFileSync(KEY_PATH, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const privateKey = createPrivateKey(readFileSync(KEY_PATH));
  return { privateKey, publicKey: createPublicKey(privateKey), path: KEY_PATH };
}
