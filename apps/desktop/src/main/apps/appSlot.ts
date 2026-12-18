import { createHash } from 'node:crypto';
import { isAppId, type AppId } from '@bike4mind/common';

/**
 * Where one install lives on this device: the app id within one signed-in scope (environment +
 * account). App ids are minted by each environment's server and are unique only there: two
 * environments (a preview seeded from another's data, a self-hosted server) can hold the same id,
 * and one device can sign in to several. So everything local an install owns - its partition, its
 * window state, its pending deletion - is keyed by the slot, never by the app id alone. The page's
 * origin stays `b4m-app://<appId>/`: storage is already separated by the partition.
 */
export type AppSlot = {
  readonly scopeTag: string;
  readonly appId: AppId;
  /** `app-<scopeTag>-<appId>`: the partition name after `persist:` and its directory name. */
  readonly key: string;
};

/** A short, stable tag for a session scope key; the key itself (an account id) is not written to disk names. */
export function scopeTagOf(scopeKey: string): string {
  return createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
}

export function appSlot(scopeTag: string, appId: AppId): AppSlot {
  return { scopeTag, appId, key: `app-${scopeTag}-${appId}` };
}

/** The slot a stored key names, or null for anything this module did not write. */
export function parseAppSlotKey(key: string): AppSlot | null {
  const match = /^app-([0-9a-f]{16})-(.+)$/.exec(key);
  if (!match || !isAppId(match[2])) return null;
  return appSlot(match[1], match[2]);
}

/** The Electron partition an install's storage lives in; one per slot, never shared. */
export function appPartition(slot: AppSlot): string {
  return `persist:${slot.key}`;
}
