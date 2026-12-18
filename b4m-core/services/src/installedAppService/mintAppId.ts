import { AppIdSchema, type AppId } from '@bike4mind/common';

const RANDOM_BYTES = 12;

/**
 * A fresh app id: `a` plus 96 random bits as lowercase hex (25 characters). The letter prefix keeps
 * it from ever being all digits (which a URL parser reads as IPv4) or an IDNA `xx--` label, so it
 * is always a valid origin host. Never reused: reinstalling after a revoke gets a new origin.
 */
export function mintAppId(): AppId {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(RANDOM_BYTES));
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return AppIdSchema.parse(`a${hex}`);
}
