import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  const preconditionFailed = { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } };
  const conflict = { name: 'ConditionalRequestConflict', $metadata: { httpStatusCode: 409 } };

  function sequencedStorage(outcomes: unknown[]) {
    const storage = storageDouble();
    const queue = [...outcomes];
    storage.upload.mockImplementation(async (_input: string | Buffer, destination: string) => {
      const next = queue.shift();
      if (next) throw next;
      return destination;
    });
    return storage;
  }

  async function putWithTimers(storage: ReturnType<typeof storageDouble>) {
    const settled = createAppFileStorage(storage).putIfAbsent('k', new Uint8Array(), 'x');
    const assertion = settled.then(
      () => 'resolved',
      error => error
    );
    await vi.advanceTimersByTimeAsync(250);
    return assertion;
  }

  describe('racing writes', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('treats 412 (the object already exists) as success without retrying', async () => {
      const storage = storageDouble(preconditionFailed);
      await expect(putWithTimers(storage)).resolves.toBe('resolved');
      expect(storage.upload).toHaveBeenCalledTimes(1);
    });

    it('retries once after a 409 and resolves when the retry lands', async () => {
      const storage = sequencedStorage([conflict]);
      await expect(putWithTimers(storage)).resolves.toBe('resolved');
      expect(storage.upload).toHaveBeenCalledTimes(2);
    });

    it('resolves when the retry after a 409 finds the object present', async () => {
      const storage = sequencedStorage([conflict, preconditionFailed]);
      await expect(putWithTimers(storage)).resolves.toBe('resolved');
      expect(storage.upload).toHaveBeenCalledTimes(2);
    });

    it('throws when the retry conflicts again', async () => {
      const storage = sequencedStorage([conflict, conflict]);
      await expect(putWithTimers(storage)).resolves.toBe(conflict);
      expect(storage.upload).toHaveBeenCalledTimes(2);
    });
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
