/**
 * Where handshakes and sealed messages get their ephemeral key pairs. Always fresh random keys,
 * except while `testing.ts` reproduces a vector: it swaps the source for the duration of one
 * synchronous constructor or seal call, and each handshake captures its source when it is built.
 * `ephemeral.test.ts` keeps `runWithEphemeralSource` and `testing.ts` out of production code.
 */
import { generateKeyPair, type KeyPair } from './primitives';

export type EphemeralKeySource = () => KeyPair;

let override: EphemeralKeySource | null = null;

/** The source a handshake or seal uses: captured once, when it starts. */
export function captureEphemeralSource(): EphemeralKeySource {
  return override ?? generateKeyPair;
}

/** For `testing.ts` only. Not reentrant: nesting would leave one caller with the other's keys. */
export function runWithEphemeralSource<T>(source: EphemeralKeySource, run: () => T): T {
  if (override !== null) throw new Error('An ephemeral key source is already installed');
  override = source;
  try {
    return run();
  } finally {
    override = null;
  }
}
