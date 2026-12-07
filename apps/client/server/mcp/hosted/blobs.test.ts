import { describe, expect, it, vi } from 'vitest';
import { configuredOrigin, createHostedBlobs, publishStorageOrigins, type SigningStorage } from './blobs';

const BASE = 'https://app.example.com';
const BUCKET = 'https://pages-bucket.storage.example.net';

const storage = (over: Partial<SigningStorage> = {}): SigningStorage => ({
  browserSigningOrigin: async () => BUCKET,
  getSignedUrl: async () => `${BUCKET}/__origin__?X-Signature=abc`,
  ...over,
});

describe('publishStorageOrigins', () => {
  it('reads the signing origins from the storage, deduped', async () => {
    expect(await publishStorageOrigins(storage())).toEqual([BUCKET]);
  });
  it('adds the upload signing origin when it differs from the browser one', async () => {
    const other = 'https://uploads.storage.example.net';
    expect(await publishStorageOrigins(storage({ getSignedUrl: async () => `${other}/k` }))).toEqual([BUCKET, other]);
  });
  it('adds nothing for a storage that cannot sign', async () => {
    const none = storage({
      browserSigningOrigin: async () => '',
      getSignedUrl: async () => {
        throw new Error('no presign');
      },
    });
    expect(await publishStorageOrigins(none)).toEqual([]);
  });
});

describe('createHostedBlobs', () => {
  it('allows the deployment and the storage, and refuses anything else', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('ok'));
    try {
      const blobs = createHostedBlobs(BASE, async () => storage());
      await expect(blobs.get(`${BUCKET}/k?sig=1`)).resolves.toMatchObject({ status: 200 });
      await expect(
        blobs.put('/api/publish/artifact/draft-upload?draftId=d', { body: new Uint8Array(1) })
      ).resolves.toMatchObject({ status: 200 });
      await expect(blobs.get('https://169.254.169.254/latest/meta-data')).rejects.toThrow(/Refused/);
      await expect(blobs.get('https://other-bucket.storage.example.net/k')).rejects.toThrow(/Refused/);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
    }
  });

  it('does not load the storage until a transfer', async () => {
    const load = vi.fn(async () => storage());
    createHostedBlobs(BASE, load);
    expect(load).not.toHaveBeenCalled();
  });
});

describe('configuredOrigin', () => {
  it('is the origin of APP_URL', () => {
    expect(configuredOrigin('https://chat.example.com/some/path')).toBe('https://chat.example.com');
  });
  it('falls back to the canonical app host for a missing or malformed APP_URL', () => {
    expect(configuredOrigin('')).toMatch(/^https?:\/\/[^/]+$/);
    expect(configuredOrigin('not a url')).toBe(configuredOrigin(''));
  });
});
