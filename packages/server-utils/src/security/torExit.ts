import { isIP } from 'node:net';
import { torExitListRepository } from '@bike4mind/database/models/auth/TorExitListModel';
import { Logger } from '@bike4mind/observability';

/** Exits change daily, so an older list says nothing about an address either way. */
const MAX_LIST_AGE_MS = 24 * 60 * 60 * 1000;

/** The form addresses are stored and looked up in: lowercase, IPv4-mapped IPv6 as IPv4. Null when not an IP. */
export function normalizeExitAddress(ip: string): string | null {
  const address = ip.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address)?.[1];
  const normalized = mapped ?? address;
  return isIP(normalized) ? normalized : null;
}

/**
 * Whether `ip` is a published Tor exit. Null means unknown: no IP, a list missing, unreadable or older
 * than 24 hours, or an IPv6 address the (IPv4) list does not cover. Callers must never treat null as a
 * reason to hold or refuse. Never throws. The list is refreshed by apps/workers/src/cron/torExitRefresh.ts.
 */
export async function isTorExit(ip: string | null | undefined): Promise<boolean | null> {
  const address = ip ? normalizeExitAddress(ip) : null;
  if (!address) return null;
  try {
    const found = await torExitListRepository.lookup(address);
    if (!found || Date.now() - found.refreshedAt.getTime() > MAX_LIST_AGE_MS) return null;
    if (found.listed) return true;
    return isIP(address) === 6 ? null : false;
  } catch (error) {
    Logger.warn('[tor-exit] Exit list lookup failed', { error: String(error) });
    return null;
  }
}
