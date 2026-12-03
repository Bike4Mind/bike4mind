import { lstat } from 'node:fs/promises';

/** A session bus socket: a filesystem path, or a Linux abstract-namespace name. */
export type BusSocketAddress = { kind: 'path'; path: string } | { kind: 'abstract'; name: string };

/**
 * The first usable `unix:path=` or `unix:abstract=` entry of a D-Bus address list
 * (https://dbus.freedesktop.org/doc/dbus-specification.html#addresses). Null when there is none:
 * other transports (tcp, nonce-tcp, launchd, autolaunch, `disabled:`) are not used.
 */
export function parseSessionBusAddress(value: string): BusSocketAddress | null {
  for (const entry of value.split(';')) {
    const colon = entry.indexOf(':');
    if (colon <= 0 || entry.slice(0, colon) !== 'unix') continue;
    const pairs = parsePairs(entry.slice(colon + 1));
    if (!pairs) continue;
    const path = pairs.get('path');
    const abstract = pairs.get('abstract');
    if (path !== undefined && abstract === undefined && path.startsWith('/')) return { kind: 'path', path };
    if (abstract !== undefined && path === undefined) return { kind: 'abstract', name: abstract };
  }
  return null;
}

function parsePairs(text: string): Map<string, string> | null {
  const pairs = new Map<string, string>();
  for (const pair of text.split(',')) {
    const equals = pair.indexOf('=');
    if (equals <= 0) return null;
    const key = pair.slice(0, equals);
    const value = unescapeValue(pair.slice(equals + 1));
    if (value === null || value === '' || pairs.has(key)) return null;
    pairs.set(key, value);
  }
  return pairs;
}

/** Undoes the address format's %XX escaping; null on a malformed escape or a NUL. */
function unescapeValue(text: string): string | null {
  if (!/^(?:[-0-9A-Za-z_/.*]|%[0-9A-Fa-f]{2})*$/.test(text)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(text);
  } catch {
    return null;
  }
  return decoded.includes('\0') ? null : decoded;
}

/** The standard per-user socket systemd and dbus-broker create, used when no address is set. */
export function runtimeDirectoryBusPath(uid: number): string {
  return `/run/user/${uid}/bus`;
}

/**
 * Where to reach the session bus, or null for none. `addressVariable` is the value of
 * DBUS_SESSION_BUS_ADDRESS: when it is set, only it is used; when unset, the runtime-directory
 * socket is used if it is a socket this user owns.
 */
export async function resolveSessionBus(
  addressVariable: string | undefined,
  uid: number
): Promise<BusSocketAddress | null> {
  if (addressVariable !== undefined && addressVariable !== '') return parseSessionBusAddress(addressVariable);
  const path = runtimeDirectoryBusPath(uid);
  try {
    const stats = await lstat(path);
    return stats.isSocket() && stats.uid === uid ? { kind: 'path', path } : null;
  } catch {
    return null;
  }
}
