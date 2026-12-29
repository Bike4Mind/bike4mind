import { ciphertextVersionPrefix } from '@bike4mind/utils/security';
import { decryptStoredSecret, encryptToken } from '../../security/tokenEncryption';

const contextOf = (handle: string) => `slack-desktop-link:${handle}`;

/**
 * Slack's one-time code, encrypted for the one Desktop flow whose state has this `handle`. It lasts as
 * long as that state does, since opening it takes the handle of a state that is still valid.
 */
export function sealSlackCode(code: string, handle: string): string {
  const sealed = encryptToken(code, contextOf(handle));
  if (!sealed) throw new Error('No Slack code to seal');
  return sealed;
}

/** The code sealed for this flow, or null for anything else. */
export function openSlackCode(sealedCode: string, handle: string): string | null {
  // Only a versioned value is bound to a context; decryption would open an unversioned one without it.
  if (!sealedCode.startsWith(ciphertextVersionPrefix)) return null;
  try {
    return decryptStoredSecret(sealedCode, contextOf(handle));
  } catch {
    return null;
  }
}
