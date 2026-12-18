import { describe, expect, it, vi } from 'vitest';
import { BobApiError, type BobApiClient } from './BobApiClient';
import type { BobRunPoller } from './BobRunPoller';
import { BobService, bobReportFileName, bobWebLink } from './BobService';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

function serviceWith(client: Partial<Record<keyof BobApiClient, unknown>> | null, scope: { key: string | null }) {
  const poller = { watch: vi.fn(async () => undefined), unwatch: vi.fn(), stopAll: vi.fn() };
  const payer = vi.fn(async () => ({ organization_id: 'org1' as string | null }));
  const service = new BobService({
    client: () => client as unknown as BobApiClient | null,
    scopeKey: () => scope.key,
    payer,
    poller: poller as unknown as BobRunPoller,
    webBase: () => (scope.key ? 'https://app.example.com' : null),
  });
  return { service, poller, payer };
}

describe('BobService', () => {
  it('reports signed-out without a session, and probes once per account', async () => {
    expect(await serviceWith(null, { key: null }).service.availability()).toBe('signed-out');

    const probe = vi.fn().mockResolvedValue('available');
    const scope = { key: 'srv|u1' };
    const { service } = serviceWith({ probe }, scope);
    expect(await service.availability()).toBe('available');
    expect(await service.availability()).toBe('available');
    expect(probe).toHaveBeenCalledTimes(1);

    scope.key = 'srv|u2';
    await service.availability();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('starts a run billed to the selected account and leaves watching to the view', async () => {
    const startRun = vi.fn().mockResolvedValue(undefined);
    const { service, poller } = serviceWith({ startRun }, { key: 'srv|u1' });
    const result = await service.start({ url: 'acme.io' });
    if (!result.ok) throw new Error(result.error);
    expect(result.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(startRun).toHaveBeenCalledWith({ url: 'acme.io', runId: result.runId, organizationId: 'org1' });
    expect(poller.watch).not.toHaveBeenCalled();
  });

  it('answers a refusal as a result and does not watch', async () => {
    const startRun = vi.fn().mockRejectedValue(new BobApiError('refused', 'No runs left today.'));
    const { service, poller } = serviceWith({ startRun }, { key: 'srv|u1' });
    expect(await service.start({ url: 'acme.io' })).toEqual({
      ok: false,
      kind: 'refused',
      error: 'No runs left today.',
    });
    expect(poller.watch).not.toHaveBeenCalled();
  });

  it('rejects payloads that fail validation before any request', async () => {
    const getRun = vi.fn();
    const getScreenshot = vi.fn();
    const { service } = serviceWith({ getRun, getScreenshot }, { key: 'srv|u1' });
    expect((await service.read('not-a-uuid')).ok).toBe(false);
    expect((await service.start({ url: 'acme.io', extra: 1 })).ok).toBe(false);
    expect((await service.screenshot({ runId: RUN_ID, view: 'tablet' })).ok).toBe(false);
    expect((await service.report('nope')).ok).toBe(false);
    expect((await service.rechecks('nope')).ok).toBe(false);
    expect((await service.recheck({ runId: RUN_ID, checkId: 'x', token: 't' })).ok).toBe(false);
    expect((await service.recheck({ runId: RUN_ID, checkId: 'x', batchId: 'not-a-uuid' })).ok).toBe(false);
    expect(getRun).not.toHaveBeenCalled();
    expect(getScreenshot).not.toHaveBeenCalled();
  });

  it('builds the web link for a published report on the signed-in server', async () => {
    const publishReport = vi
      .fn()
      .mockResolvedValue({ fullId: 'c1', fullPath: '/p/o/org1/bob-report-c1', fullVisibility: 'organization' });
    const { service } = serviceWith({ publishReport }, { key: 'srv|u1' });
    expect(await service.publishReport(RUN_ID)).toEqual({
      ok: true,
      share: { url: 'https://app.example.com/p/o/org1/bob-report-c1', visibility: 'organization', republished: false },
    });
    expect(publishReport).toHaveBeenCalledWith(RUN_ID);
  });

  it('builds a private link for a published comparison', async () => {
    const publishComparison = vi.fn().mockResolvedValue({ publicId: 'p1', path: '/p/u/u1/bob-compare-x' });
    const { service } = serviceWith({ publishComparison }, { key: 'srv|u1' });
    expect(await service.publishComparison(RUN_ID)).toEqual({
      ok: true,
      share: { url: 'https://app.example.com/p/u/u1/bob-compare-x', visibility: 'private', republished: false },
    });
  });

  it('links to the server signed in when the publish started, even if it changes mid-call', async () => {
    const scope = { key: 'srv|u1' as string | null };
    let finish: (copy: unknown) => void = () => {};
    const publishReport = vi.fn(() => new Promise(resolve => (finish = resolve)));
    const { service } = serviceWith({ publishReport }, scope);
    const pending = service.publishReport(RUN_ID);
    scope.key = null;
    finish({ fullId: 'c1', fullPath: '/p/u/u1/r', fullVisibility: 'private' });
    expect(await pending).toMatchObject({ ok: true, share: { url: 'https://app.example.com/p/u/u1/r' } });
  });

  it('refuses a published path that leaves the server', async () => {
    const publishComparison = vi.fn().mockResolvedValue({ publicId: 'p1', path: '//evil.example/x' });
    const { service } = serviceWith({ publishComparison }, { key: 'srv|u1' });
    expect((await service.publishComparison(RUN_ID)).ok).toBe(false);
    expect(bobWebLink('https://app.example.com', 'https://evil.example/x')).toBeNull();
  });

  it('saves the report markdown under the web file name, and reports a cancel', async () => {
    const getRun = vi.fn().mockResolvedValue({
      runId: RUN_ID,
      url: 'https://www.acme.io/pricing',
      status: 'ok',
      createdAt: '2026-12-17T10:00:00.000Z',
      appPath: '/bob',
      reportMarkdown: '# Report',
    });
    const { service } = serviceWith({ getRun }, { key: 'srv|u1' });
    const save = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await service.downloadReport(RUN_ID, save)).toEqual({ ok: true, saved: true });
    expect(save).toHaveBeenCalledWith({ defaultName: 'bob-report-acme-io-pricing-2026-12-17.md', content: '# Report' });
    expect(await service.downloadReport(RUN_ID, save)).toEqual({ ok: true, saved: false });
    expect(bobReportFileName('acme.io', '2026-12-17')).toBe('bob-report-acme-io-2026-12-17.md');
  });

  it('validates share and download payloads before any request', async () => {
    const publishReport = vi.fn();
    const publishComparison = vi.fn();
    const getRun = vi.fn();
    const save = vi.fn();
    const { service } = serviceWith({ publishReport, publishComparison, getRun }, { key: 'srv|u1' });
    expect((await service.publishReport('nope')).ok).toBe(false);
    expect((await service.publishComparison({ id: RUN_ID })).ok).toBe(false);
    expect((await service.downloadReport('../x', save)).ok).toBe(false);
    expect(publishReport).not.toHaveBeenCalled();
    expect(publishComparison).not.toHaveBeenCalled();
    expect(getRun).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('stops every poll on a scope change', () => {
    const { service, poller } = serviceWith({}, { key: 'srv|u1' });
    service.scopeChanged('account-switched');
    expect(poller.stopAll).toHaveBeenCalledWith('account-switched');
  });
});
