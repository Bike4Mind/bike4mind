import { describe, expect, it, vi } from 'vitest';
import type { AuthenticatedApiClient } from '@bike4mind/client-auth';
import { BobApiClient } from './BobApiClient';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';
const CAPTURE_ID = '7f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';
const upload = (name: string) => ({ url: `https://store.example.com/${name}`, headers: { 'x-amz-meta': '1' } });

const clientWith = (post: unknown) => new BobApiClient({ post } as unknown as AuthenticatedApiClient);

describe('BobApiClient signed-in capture', () => {
  it('asks the server for upload URLs with the object sizes', async () => {
    const post = vi.fn().mockResolvedValue({
      ok: true,
      captureId: CAPTURE_ID,
      expiresAt: '2026-12-22T10:10:00.000Z',
      uploads: { bundle: upload('b'), pages: [{ desktop: upload('d'), phone: upload('p') }] },
    });
    const request = { bundleBytes: 120, pages: [{ desktop: 4, phone: 2 }] };
    const answer = await clientWith(post).startCapture(request);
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
    await expect(clientWith(post).startCapture({ bundleBytes: 1, pages: [{ desktop: 1, phone: 1 }] })).rejects.toThrow(
      'shape this app does not read'
    );
  });

  it('adds signedIn and captureId to the start body only together', async () => {
    const post = vi.fn().mockResolvedValue({ ok: true });
    const client = clientWith(post);
    await client.startRun({ url: 'mail.example.com', runId: RUN_ID, signedIn: true, captureId: CAPTURE_ID });
    await client.startRun({ url: 'mail.example.com', runId: RUN_ID, signedIn: true });
    expect(post.mock.calls[0][1]).toEqual({
      url: 'mail.example.com',
      runId: RUN_ID,
      signedIn: true,
      captureId: CAPTURE_ID,
    });
    expect(post.mock.calls[1][1]).toEqual({ url: 'mail.example.com', runId: RUN_ID });
  });
});
