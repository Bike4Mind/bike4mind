import { describe, expect, it, vi } from 'vitest';
import { bobStartRequestSchema } from '@shared/bob';
import { BobApiError, type BobApiClient } from './BobApiClient';
import type { BobPut } from './BobCaptureUpload';
import type { BobComparisonPoller } from './BobComparisonPoller';
import type { BobRunPoller } from './BobRunPoller';
import { BobService } from './BobService';
import type { BobCaptureResult } from './BobSignedInCapture';
import type { BobAskConsent } from './BobSignedInConsent';

const CAPTURE_ID = '7f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b';

const CAPTURED: BobCaptureResult = {
  ok: true,
  bundle: {
    landingUrl: 'https://mail.example.com/',
    capturedAt: '2026-12-22T10:00:00.000Z',
    pages: [
      {
        url: 'https://mail.example.com/',
        redirects: [],
        markdown: '# Inbox',
        html: '<h1>Inbox</h1>',
        truncated: false,
      },
    ],
  },
  screenshots: [{ desktop: Buffer.from('desk'), phone: Buffer.from('ph') }],
};

const UPLOADS = {
  bundle: { url: 'https://store.example.com/bundle', headers: { 'content-type': 'application/json' } },
  pages: [
    {
      desktop: { url: 'https://store.example.com/d0', headers: { 'content-type': 'image/png' } },
      phone: { url: 'https://store.example.com/p0', headers: { 'content-type': 'image/png' } },
    },
  ],
};

function setup(
  options: {
    allowed?: boolean;
    captured?: BobCaptureResult;
    put?: BobPut;
    startRun?: unknown;
    startCapture?: unknown;
    requireSignedInReads?: () => Promise<void>;
    covered?: boolean;
  } = {}
) {
  const startRun = options.startRun ?? vi.fn().mockResolvedValue(undefined);
  const startCapture = options.startCapture ?? vi.fn().mockResolvedValue({ captureId: CAPTURE_ID, uploads: UPLOADS });
  const requireSignedInReads = vi.fn(options.requireSignedInReads ?? (async () => undefined));
  const classify = vi.fn();
  const client = { startRun, startCapture, requireSignedInReads, classify } as unknown as BobApiClient;
  const capture = vi.fn(async (_url: string, _signal: AbortSignal) => options.captured ?? CAPTURED);
  const allowed = vi.fn(async () => options.allowed ?? true);
  const put = vi.fn<BobPut>(options.put ?? (async () => ({ ok: true, status: 200 })));
  const usesImportedCookies = vi.fn(() => ({ ok: true as const, signedIn: options.covered ?? true }));
  const payer = vi.fn(async () => ({ organization_id: 'org1' as string | null }));
  const service = new BobService({
    client: () => client,
    scopeKey: () => 'srv|u1',
    payer,
    poller: { stopAll: vi.fn() } as unknown as BobRunPoller,
    comparisonPoller: { stopAll: vi.fn() } as unknown as BobComparisonPoller,
    reportSession: () => null,
    signedIn: {
      session: () => ({ capture, cookies: { usesImportedCookies, retire: vi.fn() } }),
      consent: { allowed },
      put,
    },
  });
  return {
    service,
    startRun,
    startCapture,
    requireSignedInReads,
    capture,
    allowed,
    put,
    payer,
    usesImportedCookies,
    classify,
  };
}

const ask: BobAskConsent = async () => 'once';

describe('bobStartRequestSchema', () => {
  it('takes signedIn only as true', () => {
    expect(bobStartRequestSchema.safeParse({ url: 'acme.io', signedIn: true }).success).toBe(true);
    expect(bobStartRequestSchema.safeParse({ url: 'acme.io' }).success).toBe(true);
    expect(bobStartRequestSchema.safeParse({ url: 'acme.io', signedIn: false }).success).toBe(false);
    expect(bobStartRequestSchema.safeParse({ url: 'acme.io', captureId: CAPTURE_ID }).success).toBe(false);
  });
});

describe('BobService.start signed in', () => {
  it('asks, captures, uploads the pages, then starts the run with the capture id', async () => {
    const { service, startRun, startCapture, capture, allowed, put } = setup();
    const result = await service.start({ url: 'mail.example.com', signedIn: true }, ask);
    if (!result.ok) throw new Error(result.error);

    expect(allowed).toHaveBeenCalledWith(new URL('https://mail.example.com/'), ask, expect.any(AbortSignal));
    expect(capture).toHaveBeenCalledWith('https://mail.example.com/', expect.any(AbortSignal));
    const bundleJson = JSON.stringify(CAPTURED.ok ? CAPTURED.bundle : null);
    expect(startCapture).toHaveBeenCalledWith(
      {
        bundleBytes: Buffer.byteLength(bundleJson),
        pages: [{ desktop: 4, phone: 2 }],
      },
      expect.any(AbortSignal)
    );
    expect(put.mock.calls.map(([url]) => url)).toEqual([
      'https://store.example.com/bundle',
      'https://store.example.com/d0',
      'https://store.example.com/p0',
    ]);
    const [, bundlePut] = put.mock.calls[0];
    expect(bundlePut.headers).toEqual({ 'content-type': 'application/json' });
    expect(bundlePut.redirect).toBe('error');
    expect(Buffer.from(bundlePut.body).toString('utf8')).toBe(bundleJson);
    expect(startRun).toHaveBeenCalledWith(
      {
        url: 'mail.example.com',
        runId: result.runId,
        organizationId: 'org1',
        signedIn: true,
        captureId: CAPTURE_ID,
      },
      expect.any(AbortSignal)
    );
  });

  it('sends the same start as today with the switch off, and never captures', async () => {
    const { service, startRun, requireSignedInReads, capture, allowed } = setup();
    const result = await service.start({ url: 'acme.io' }, ask);
    expect(requireSignedInReads).not.toHaveBeenCalled();
    if (!result.ok) throw new Error(result.error);
    expect(startRun).toHaveBeenCalledWith({ url: 'acme.io', runId: result.runId, organizationId: 'org1' });
    expect(allowed).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('never falls back to a signed-out read on a server without signed-in reads', async () => {
    const error = 'This server does not support signed-in reads yet, so Bob did not read the site.';
    const { service, startRun, startCapture, capture, allowed, put } = setup({
      requireSignedInReads: async () => {
        throw new BobApiError('failed', error);
      },
    });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toEqual({
      ok: false,
      kind: 'failed',
      error,
    });
    expect(allowed).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(startCapture).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('starts nothing and uploads nothing when the user declines', async () => {
    const { service, startRun, startCapture, capture, put } = setup({ allowed: false });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toMatchObject({
      ok: false,
      kind: 'refused',
    });
    expect(capture).not.toHaveBeenCalled();
    expect(startCapture).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('stops a capture when the desktop account changes before it returns', async () => {
    const { service, capture, startCapture, startRun, put } = setup();
    capture.mockImplementation(async (_url, signal) => {
      service.scopeChanged('account-switched');
      expect(signal.aborted).toBe(true);
      return CAPTURED;
    });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toMatchObject({
      ok: false,
      kind: 'refused',
    });
    expect(startCapture).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('sends no page bytes if the upload authorization returns after the account changes', async () => {
    const uploadAuthorization = Promise.withResolvers<{ captureId: string; uploads: typeof UPLOADS }>();
    const startCapture = vi.fn(() => uploadAuthorization.promise);
    const { service, startRun, put } = setup({ startCapture });
    const read = service.start({ url: 'mail.example.com', signedIn: true }, ask);
    await vi.waitFor(() => expect(startCapture).toHaveBeenCalledOnce());
    service.scopeChanged('signed-out');
    uploadAuthorization.resolve({ captureId: CAPTURE_ID, uploads: UPLOADS });
    expect(await read).toMatchObject({ ok: false, kind: 'refused' });
    expect(put).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('does not send a covered address to automatic panel classification', async () => {
    const { service, classify } = setup();
    expect(await service.classify({ url: 'mail.example.com/inbox' })).toEqual({ ok: true, suggestion: null });
    expect(classify).not.toHaveBeenCalled();
  });

  it('ends with the capture message when the site is not signed in, and uploads nothing', async () => {
    const error = "You're not signed in to this site in Bob's browser, so Bob can't read it signed in.";
    const { service, startRun, startCapture, put } = setup({ captured: { ok: false, kind: 'not-signed-in', error } });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toEqual({
      ok: false,
      kind: 'failed',
      error,
    });
    expect(startCapture).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('does not start the run when an upload fails', async () => {
    const { service, startRun, put } = setup({
      put: async (url, { signal }) =>
        url === UPLOADS.bundle.url
          ? { ok: false, status: 403 }
          : new Promise((_resolve, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            ),
    });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toEqual({
      ok: false,
      kind: 'failed',
      error: 'Uploading the pages failed with HTTP 403.',
    });
    expect(put.mock.calls.every(([, { signal }]) => signal.aborted)).toBe(true);
    expect(startRun).not.toHaveBeenCalled();
  });

  it('does not start the run when the storage cannot be reached', async () => {
    const { service, startRun } = setup({
      put: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const result = await service.start({ url: 'mail.example.com', signedIn: true }, ask);
    expect(result).toMatchObject({ ok: false, kind: 'failed' });
    expect(startRun).not.toHaveBeenCalled();
  });

  it("answers the server's refusal of the upload in its own words", async () => {
    const startCapture = vi
      .fn()
      .mockRejectedValue(new BobApiError('failed', 'Signed-in reads are not available right now.', 503));
    const { service, startRun, put } = setup({ startCapture });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toEqual({
      ok: false,
      kind: 'failed',
      error: 'Signed-in reads are not available right now.',
    });
    expect(put).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('answers a failed start after the upload', async () => {
    const startRun = vi.fn().mockRejectedValue(new BobApiError('refused', 'No runs left today.'));
    const { service, put } = setup({ startRun });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toEqual({
      ok: false,
      kind: 'refused',
      error: 'No runs left today.',
    });
    expect(put).toHaveBeenCalledTimes(3);
  });

  it('refuses without asking when the imported cookies no longer cover the site', async () => {
    const { service, allowed, capture, startRun, usesImportedCookies } = setup({ covered: false });
    expect(await service.start({ url: 'mail.example.com', signedIn: true }, ask)).toMatchObject({
      ok: false,
      kind: 'failed',
    });
    expect(usesImportedCookies).toHaveBeenCalledWith({ url: 'https://mail.example.com/' });
    expect(allowed).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(startRun).not.toHaveBeenCalled();
  });

  it('reads the payer before the capture, so a switch mid-capture cannot bill another account', async () => {
    const { service, payer, capture, startRun } = setup();
    capture.mockImplementation(async () => {
      payer.mockResolvedValue({ organization_id: 'org2' });
      return CAPTURED;
    });
    const result = await service.start({ url: 'mail.example.com', signedIn: true }, ask);
    if (!result.ok) throw new Error(result.error);
    expect(payer).toHaveBeenCalledOnce();
    expect(startRun).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org1' }), expect.any(AbortSignal));
  });

  it('refuses an address it cannot read before asking', async () => {
    const { service, allowed } = setup();
    for (const url of ['localhost', 'mail.example.com:8443', '10.0.0.1', 'https://u:p@mail.example.com']) {
      expect(await service.start({ url, signedIn: true }, ask)).toMatchObject({ ok: false, field: 'url' });
    }
    expect(allowed).not.toHaveBeenCalled();
  });
});
