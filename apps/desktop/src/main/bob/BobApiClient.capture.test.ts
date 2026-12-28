import { AxiosError, type AxiosResponse } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { BobApiClient } from './BobApiClient';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
const CAPTURE_ID = '7f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
const signal = new AbortController().signal;
const upload = (name: string) => ({ url: `https://store.example.com/${name}`, headers: { 'x-amz-meta': '1' } });

const clientWith = (post: unknown) => new BobApiClient({ post } as unknown as AuthenticatedApiClient);

const httpError = (status: number, data: unknown) =>
  new AxiosError('refused', 'ERR_BAD_REQUEST', undefined, undefined, { status, data, headers: {} } as AxiosResponse);

describe('BobApiClient.requireSignedInReads', () => {
  it.each([{ field: 'capture' }, { code: 'signed_in' }])('passes on the missing-capture refusal %j', async marker => {
    const post = vi.fn().mockRejectedValue(httpError(400, { ok: false, error: 'Needs a capture.', ...marker }));
    await expect(clientWith(post).requireSignedInReads()).resolves.toBeUndefined();
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][0]).toBe('/api/premium-bob/bob-run');
    expect(post.mock.calls[0][1]).toEqual({ url: 'http://127.0.0.1', runId: expect.any(String), signedIn: true });
  });

  it('refuses a server that ignores signedIn, whether it refuses the address or answers ok', async () => {
    const ignored = vi
      .fn()
      .mockRejectedValue(httpError(400, { ok: false, error: 'Bob cannot read that address.', field: 'url' }));
    await expect(clientWith(ignored).requireSignedInReads()).rejects.toThrow('does not support signed-in reads yet');
    const accepted = vi.fn().mockResolvedValue({ ok: true });
    await expect(clientWith(accepted).requireSignedInReads()).rejects.toThrow('does not support signed-in reads yet');
  });

  it('keeps any other failure in its own words', async () => {
    const missing = vi.fn().mockRejectedValue(httpError(404, { error: 'No API route matches this path' }));
    await expect(clientWith(missing).requireSignedInReads()).rejects.toMatchObject({ kind: 'unavailable' });
    const denied = vi
      .fn()
      .mockRejectedValue(httpError(403, { ok: false, code: 'signed_in', error: 'Use a signed-in app session.' }));
    await expect(clientWith(denied).requireSignedInReads()).rejects.toMatchObject({ status: 403 });
    const offline = vi.fn().mockRejectedValue(httpError(503, { ok: false, code: 'signed_in', error: 'Offline.' }));
    await expect(clientWith(offline).requireSignedInReads()).rejects.toMatchObject({ status: 503 });
    const refused = vi.fn().mockResolvedValue({ ok: false, error: 'Bob is busy.' });
    await expect(clientWith(refused).requireSignedInReads()).rejects.toMatchObject({ kind: 'refused' });
  });
});

describe('BobApiClient signed-in capture', () => {
  it('asks the server for upload URLs with the object sizes', async () => {
    const post = vi.fn().mockResolvedValue({
      ok: true,
      captureId: CAPTURE_ID,
      expiresAt: '2026-12-22T10:10:00.000Z',
      uploads: { bundle: upload('b'), pages: [{ desktop: upload('d'), phone: upload('p') }] },
    });
    const request = { bundleBytes: 120, pages: [{ desktop: 4, phone: 2 }] };
    const answer = await clientWith(post).startCapture(request, signal);
    expect(post.mock.calls[0][0]).toBe('/api/premium-bob/bob-capture');
    expect(post.mock.calls[0][1]).toEqual(request);
    expect(answer).toEqual({
      captureId: CAPTURE_ID,
      uploads: { bundle: upload('b'), pages: [{ desktop: upload('d'), phone: upload('p') }] },
    });
  });

  it('refuses an answer with a URL missing for a page', async () => {
    const post = vi
      .fn()
      .mockResolvedValue({ ok: true, captureId: CAPTURE_ID, uploads: { bundle: upload('b'), pages: [] } });
    await expect(
      clientWith(post).startCapture({ bundleBytes: 1, pages: [{ desktop: 1, phone: 1 }] }, signal)
    ).rejects.toThrow('shape this app does not read');
  });

  it.each(['http://store.example.com/bundle', 'unparseable-address'])('rejects a storage URL of %s', async url => {
    const post = vi.fn().mockResolvedValue({
      ok: true,
      captureId: CAPTURE_ID,
      uploads: { bundle: { url, headers: {} }, pages: [] },
    });
    await expect(clientWith(post).startCapture({ bundleBytes: 1, pages: [] }, signal)).rejects.toThrow(
      'shape this app does not read'
    );
  });

  it('adds signedIn and captureId to the start body only together', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true });
    const client = clientWith(post);
    await client.startRun({ url: 'mail.example.com', runId: RUN_ID, signedIn: true, captureId: CAPTURE_ID });
    await client.startRun({ url: 'mail.example.com', runId: RUN_ID });
    expect(post.mock.calls[0][1]).toEqual({
      url: 'mail.example.com',
      runId: RUN_ID,
      signedIn: true,
      captureId: CAPTURE_ID,
    });
    expect(post.mock.calls[1][1]).toEqual({ url: 'mail.example.com', runId: RUN_ID });
  });
});
