import { createHash } from 'node:crypto';
import type { HostKeyOffer } from '@shared/hostConnection';

/**
 * A host key read off a machine and not trusted yet: what the dialog shows (HostKeyOffer) plus the
 * one known_hosts line, `<name> <keyType> <base64>`, that trusts it once the user confirms.
 */
export type CapturedHostKey = HostKeyOffer & { knownHostsLine: string };

/**
 * Reads the host key a destination presents, without trusting it or writing anything. The add flow
 * (ManualHostAdder) and the saved-host review (HostKeyReviewer) take any implementation; today's
 * is HostKeyInspector. Whatever reads the key, the dialog, the trust check and DesktopKnownHosts
 * stay the same.
 */
export type HostKeyCapture = { capture(destination: string, signal: AbortSignal): Promise<CapturedHostKey> };

/** A known_hosts name as ssh looks it up: `host`, or `[host]:port` off port 22. */
const NAME = /^(?:[A-Za-z0-9._:-]+|\[[A-Za-z0-9._:-]+\]:\d{1,5})$/;
const KEY_TYPE = /^[A-Za-z0-9@.-]{1,64}$/;
const PUBLIC_KEY = /^[A-Za-z0-9+/]+={0,2}$/;

export type KnownHostsLine = { name: string; keyType: string; publicKey: string };

export const isKnownHostsName = (name: string): boolean => NAME.test(name);

/** The known_hosts name ssh checks for `host` on `port`. */
export const knownHostsName = (host: string, port: number): string => (port === 22 ? host : `[${host}]:${port}`);

/** The parts of `<name> <keyType> <base64>`, or null for anything else (a pattern, a marker, a hash). */
export function parseKnownHostsLine(line: string): KnownHostsLine | null {
  const parts = line.trim().split(/\s+/);
  if (parts.length !== 3) return null;
  const [name, keyType, publicKey] = parts;
  return NAME.test(name) && KEY_TYPE.test(keyType) && PUBLIC_KEY.test(publicKey) ? { name, keyType, publicKey } : null;
}

export const formatKnownHostsLine = ({ name, keyType, publicKey }: KnownHostsLine): string =>
  `${name} ${keyType} ${publicKey}`;

/** OpenSSH's SHA256 fingerprint: unpadded base64 of the SHA-256 of the key blob. */
export function sha256Fingerprint(publicKey: string): string {
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

/**
 * The line of `key`, checked against what the user is shown: one plain known_hosts line whose key
 * has the fingerprint and type on show. Throws otherwise, so no capture can show one key and
 * trust another.
 */
export function capturedLine(key: CapturedHostKey): KnownHostsLine {
  const line = parseKnownHostsLine(key.knownHostsLine);
  if (!line || line.keyType !== key.keyType || sha256Fingerprint(line.publicKey) !== key.fingerprint) {
    throw new Error('The host key read does not match the fingerprint shown, so nothing was offered.');
  }
  return line;
}
