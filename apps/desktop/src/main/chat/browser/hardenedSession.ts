import { session as electronSession, type Session } from 'electron';
import type { CookieImportState } from '@shared/browserCookies';
import { CookieImporter } from './cookies/CookieImporter';

/** No permission prompts and no downloads: where every partition the app reads the web through starts. */
export function hardenSession(partition: Session): Session {
  partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on('will-download', event => {
    event.preventDefault();
  });
  return partition;
}

/**
 * A cookie importer over a hardened partition of its own, opened on first use so that creating one
 * at startup costs nothing. Each partition is a separate jar: importing into one never touches another.
 */
export function createCookieJar(partition: string, onChanged?: (state: CookieImportState) => void): CookieImporter {
  let jar: Session | undefined;
  return new CookieImporter(() => (jar ??= hardenSession(electronSession.fromPartition(partition))), onChanged);
}
