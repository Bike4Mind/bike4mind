import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readSealedKeyIds } from './sealedKeyIds';
import { WrappedKeyCipher } from './wrappedKeyCipher';

const vault = (tokens: unknown) => async () => JSON.stringify({ version: 1, tokens });

describe('readSealedKeyIds', () => {
  it('collects each distinct key id the sealed blobs name, skipping 0600 blobs', async () => {
    const first = randomUUID();
    const second = randomUUID();
    const seal = (keyId: string) => new WrappedKeyCipher(keyId, randomBytes(32)).encryptString('{}').toString('base64');
    const keyIds = await readSealedKeyIds(
      vault({
        'https://a': seal(first),
        'https://b': seal(first),
        'https://c': seal(second),
        'https://d': Buffer.from('{}').toString('base64'),
      })
    );
    expect(keyIds.sort()).toEqual([first, second].sort());
  });

  it.each([
    ['no vault', async () => null],
    ['an unparseable vault', async () => 'not json'],
    ['a vault without tokens', async () => '{"version":1}'],
  ])('finds none in %s', async (_case, read) => {
    expect(await readSealedKeyIds(read)).toEqual([]);
  });

  it('rejects when the vault cannot be read', async () => {
    await expect(readSealedKeyIds(() => Promise.reject(new Error('EACCES')))).rejects.toThrow('EACCES');
  });
});
