/**
 * The rekey vector run in full: every record from the first through two rekey boundaries, with
 * the stream hash. Slow by design (131k records), so it runs in the `test:repo` lane;
 * `vectors.test.ts` checks the same samples by fast-forwarding to each boundary.
 */
import { describe, expect, it } from 'vitest';
import { hex, rawRelayChannels, relayVector, sendRekeyRecord, streamHasher, vectors } from './__fixtures__/vectorFile';

describe('secure channel rekey vectors, full run', () => {
  it.each(vectors.rekey.map(vector => [vector.id, vector] as const))(
    '%s',
    (_id, vector) => {
      const { client, host } = rawRelayChannels(relayVector(vector.handshake));
      const samples = new Map(vector.samples.map(sample => [sample.index, sample.ciphertext]));
      const hasher = streamHasher();
      for (let index = 0; index < vector.envelopeCount; index++) {
        const record = sendRekeyRecord(client, host, index);
        hasher.add(record);
        const sample = samples.get(index);
        if (sample !== undefined) expect(hex(record)).toBe(sample);
      }
      expect(hasher.digest()).toBe(vector.recordsSha256);
    },
    120_000
  );
});
