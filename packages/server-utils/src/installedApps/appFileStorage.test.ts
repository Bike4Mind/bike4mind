import { describe, expect, it, vi } from 'vitest';
import { createAppFileStorage } from './appFileStorage';

function storageDouble(uploadError?: unknown) {
  return {
    upload: vi.fn(async (_input: string | Buffer, destination: string) => {
      if (uploadError) throw uploadError;
      return destination;
    }),
    getSignedUrl: vi.fn(async (path: string) => `https://bucket.example.test/${path}?sig=1`),
  };
}

describe('createAppFileStorage', () => {
  it('writes create-only, with the given content type and an immutable cache policy', async () => {
    const storage = storageDouble();
    await createAppFileStorage(storage).putIfAbsent('k', new Uint8Array([1, 2]), 'text/html; charset=utf-8');

    expect(storage.upload).toHaveBeenCalledWith(Buffer.from([1, 2]), 'k', {
      ContentType: 'text/html; charset=utf-8',
      CacheControl: 'public, max-age=31536000, immutable',
      IfNoneMatch: '*',
    });
  });

  it.each([
    ['PreconditionFailed', { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } }],
    ['ConditionalRequestConflict', { name: 'ConditionalRequestConflict', $metadata: { httpStatusCode: 409 } }],
  ])('treats %s (the object already exists) as success', async (_name, error) => {
    await expect(createAppFileStorage(storageDouble(error)).putIfAbsent('k', new Uint8Array(), 'x')).resolves.toBe(
      undefined
    );
  });

  it('rethrows any other storage failure', async () => {
    const failure = Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
    await expect(createAppFileStorage(storageDouble(failure)).putIfAbsent('k', new Uint8Array(), 'x')).rejects.toBe(
      failure
    );
  });

  it('signs a browser-audience GET that serves the file with its content type', async () => {
    const storage = storageDouble();
    const url = await createAppFileStorage(storage).signedGetUrl('k', 900, 'text/javascript');
    expect(url).toBe('https://bucket.example.test/k?sig=1');
    expect(storage.getSignedUrl).toHaveBeenCalledWith('k', 'get', {
      expiresIn: 900,
      audience: 'browser',
      ResponseContentType: 'text/javascript',
    });
  });
});
