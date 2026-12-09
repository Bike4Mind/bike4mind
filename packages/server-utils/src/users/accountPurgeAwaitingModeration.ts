/**
 * The account owns files whose moderation verdict is still due, so it must keep them (a verdict of
 * 'blocked' retains the file) and the purge is retried by a later run. Thrown once the account's other
 * knowledge files are gone, before its app files, import archives and storage prefixes are purged.
 * Its own module so tests that stub purgeAccountFiles still see the real class.
 */
export class AccountPurgeAwaitingModerationError extends Error {
  constructor(readonly fileIds: readonly string[]) {
    super(`Account purge is waiting for moderation of file(s) ${fileIds.join(', ')}`);
    this.name = 'AccountPurgeAwaitingModerationError';
  }
}
