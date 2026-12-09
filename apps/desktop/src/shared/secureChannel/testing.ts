/**
 * TEST-ONLY entry: reproduces test vectors by fixing the ephemeral key a handshake or sealed
 * message uses. A reused ephemeral key breaks every security property of the channel, so this
 * module is not exported from `index.ts` and `ephemeral.test.ts` fails if any non-test
 * file imports it.
 */
import { runWithEphemeralSource } from './ephemeral';
import { keyPairFromPrivateKey } from './primitives';

/**
 * Runs `start` (a handshake constructor, or a `sealMessage` call) with `privateKey` as the one
 * ephemeral key it may draw. A second draw throws instead of silently falling back to a random key.
 */
export function withFixedEphemeral<T>(privateKey: Uint8Array, start: () => T): T {
  const key = Uint8Array.from(privateKey);
  let drawn = false;
  return runWithEphemeralSource(() => {
    if (drawn) throw new Error('The fixed ephemeral key was drawn twice');
    drawn = true;
    return keyPairFromPrivateKey(key);
  }, start);
}
