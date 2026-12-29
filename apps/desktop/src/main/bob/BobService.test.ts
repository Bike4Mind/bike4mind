import { describe, expect, it, vi } from 'vitest';
import { BobApiError, type BobApiClient } from './BobApiClient';
import type { BobComparisonPoller } from './BobComparisonPoller';
import type { BobCookies } from './BobCookies';
import type { BobRunPoller } from './BobRunPoller';
import { BobService, bobReportFileName, bobWebLink, type BobChooseSaveFile } from './BobService';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

function serviceWith(client: Partial<Record<keyof BobApiClient, unknown>> | null, scope: { key: string | null }) {
  const poller = { watch: vi.fn(async () => undefined), unwatch: vi.fn(), stopAll: vi.fn() };
  const comparisonPoller = { watch: vi.fn(async () => undefined), unwatch: vi.fn(), stopAll: vi.fn() };
  const payer = vi.fn(async () => ({ organization_id: 'org1' as string | null }));
  const api = client as unknown as BobApiClient | null;
  const service = new BobService({
    cookies: { clearOnQuit: vi.fn(async () => undefined) } as unknown as BobCookies,
    client: () => api,
    scopeKey: () => scope.key,
    payer,
    poller: poller as unknown as BobRunPoller,
    comparisonPoller: comparisonPoller as unknown as BobComparisonPoller,
    reportSession: () => {
      const key = scope.key;
      return key && api
        ? { client: api, webBase: 'https://app.example.com', isCurrent: () => scope.key === key }
        : null;
    },
  });
  return { service, poller, comparisonPoller, payer };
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

  it('peeks without waiting on a slow probe, and answers from the cache once it lands', async () => {
    let finish: (value: string) => void = () => undefined;
    const probe = vi.fn(() => new Promise<string>(resolve => (finish = resolve)));
    const { service } = serviceWith({ probe }, { key: 'srv|u1' });
    expect(service.peekAvailability()).toBeUndefined();
    expect(service.peekAvailability()).toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(1);
    finish('available');
    await vi.waitFor(() => expect(service.peekAvailability()).toBe('available'));
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('peeks signed-out without probing', () => {
    const probe = vi.fn();
    expect(serviceWith({ probe }, { key: null }).service.peekAvailability()).toBe('signed-out');
    expect(probe).not.toHaveBeenCalled();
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

  it('forwards the panel choice on start', async () => {
    const startRun = vi.fn().mockResolvedValue(undefined);
    const { service } = serviceWith({ startRun }, { key: 'srv|u1' });
    const result = await service.start({ url: 'acme.io', packId: 'panel-v2', packSource: 'router' });
    if (!result.ok) throw new Error(result.error);
    expect(startRun).toHaveBeenCalledWith({
      url: 'acme.io',
      packId: 'panel-v2',
      packSource: 'router',
      runId: result.runId,
      organizationId: 'org1',
    });
  });

  it('bills panel and reader calls to the selected account', async () => {
    const listPanels = vi.fn().mockResolvedValue([]);
    const savePanel = vi.fn().mockResolvedValue({ id: 'p' });
    const deleteReader = vi.fn().mockResolvedValue([]);
    const getQuota = vi.fn().mockResolvedValue({ limit: 1, left: 1, nextSlotAt: null });
    const { service } = serviceWith({ listPanels, savePanel, deleteReader, getQuota }, { key: 'srv|u1' });
    await service.panels();
    const panel = { name: 'Mine', basedOn: 'panel-v2', readers: ['dex', 'raj', 'iris'] };
    await service.savePanel(panel);
    await service.deleteReader({ id: 'custom-0123456789abcdef01234567' });
    await service.quota({ customReaders: true });
    expect(listPanels).toHaveBeenCalledWith('org1');
    expect(savePanel).toHaveBeenCalledWith(panel, 'org1');
    expect(deleteReader).toHaveBeenCalledWith('custom-0123456789abcdef01234567', 'org1');
    expect(getQuota).toHaveBeenCalledWith('org1', { customReaders: true });
  });

  it('rejects panel, reader and suggestion payloads that fail validation before any request', async () => {
    const savePanel = vi.fn();
    const saveReader = vi.fn();
    const deletePanel = vi.fn();
    const classify = vi.fn();
    const { service } = serviceWith({ savePanel, saveReader, deletePanel, classify }, { key: 'srv|u1' });
    expect((await service.savePanel({ name: 'x', basedOn: 'panel-v2', readers: ['dex'] })).ok).toBe(false);
    expect((await service.savePanel({ name: 'x', basedOn: 'panel-v2', readers: ['a', 'b', 'c'], token: 't' })).ok).toBe(
      false
    );
    expect((await service.saveReader({ copiedFrom: 'esi', fields: { age: 3 } })).ok).toBe(false);
    expect((await service.saveReader({ id: 'nope', fields: {} })).ok).toBe(false);
    expect((await service.deletePanel({ id: 'cpanel-zz' })).ok).toBe(false);
    expect((await service.classify({ url: '' })).ok).toBe(false);
    expect((await service.quota({ customReaders: 'yes' })).ok).toBe(false);
    expect(savePanel).not.toHaveBeenCalled();
    expect(saveReader).not.toHaveBeenCalled();
    expect(deletePanel).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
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
    const getComparison = vi.fn().mockResolvedValue({ you: {}, them: { signedIn: false } });
    const publishComparison = vi.fn().mockResolvedValue({ publicId: 'p1', path: '/p/u/u1/bob-compare-x' });
    const { service } = serviceWith({ getComparison, publishComparison }, { key: 'srv|u1' });
    expect(await service.publishComparison(RUN_ID)).toEqual({
      ok: true,
      share: { url: 'https://app.example.com/p/u/u1/bob-compare-x', visibility: 'private', republished: false },
    });
  });

  it.each(['you', 'them'] as const)('refuses to share a comparison with a signed-in %s side', async side => {
    const getComparison = vi.fn().mockResolvedValue({ you: {}, them: {}, [side]: { signedIn: true } });
    const publishComparison = vi.fn();
    const { service } = serviceWith({ getComparison, publishComparison }, { key: 'srv|u1' });

    expect(await service.publishComparison(RUN_ID)).toMatchObject({ ok: false, kind: 'refused' });
    expect(getComparison).toHaveBeenCalledExactlyOnceWith(RUN_ID);
    expect(publishComparison).not.toHaveBeenCalled();
  });

  it('does not share a comparison if reading it fails or the session closes during the read', async () => {
    const scope = { key: 'srv|u1' as string | null };
    const getComparison = vi
      .fn()
      .mockRejectedValueOnce(new BobApiError('failed', 'Reading the comparison failed.'))
      .mockImplementationOnce(async () => {
        scope.key = null;
        return { you: {}, them: {} };
      });
    const publishComparison = vi.fn();
    const { service } = serviceWith({ getComparison, publishComparison }, scope);

    expect(await service.publishComparison(RUN_ID)).toMatchObject({ ok: false, kind: 'failed' });
    expect(await service.publishComparison(RUN_ID)).toMatchObject({ ok: false, kind: 'signed-out' });
    expect(publishComparison).not.toHaveBeenCalled();
  });

  it('discards a web copy result when its session has since closed', async () => {
    const scope = { key: 'srv|u1' as string | null };
    let finish: (copy: unknown) => void = () => {};
    const publishReport = vi.fn(() => new Promise(resolve => (finish = resolve)));
    const { service } = serviceWith({ publishReport }, scope);
    const pending = service.publishReport(RUN_ID);
    scope.key = null;
    finish({ fullId: 'c1', fullPath: '/p/u/u1/r', fullVisibility: 'private' });
    expect(await pending).toMatchObject({ ok: false, kind: 'signed-out' });
  });

  it('refuses a published path that leaves the server', async () => {
    const getComparison = vi.fn().mockResolvedValue({ you: {}, them: {} });
    const publishComparison = vi.fn().mockResolvedValue({ publicId: 'p1', path: '//evil.example/x' });
    const { service } = serviceWith({ getComparison, publishComparison }, { key: 'srv|u1' });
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
    const write = vi.fn(async (_content: string) => {});
    const choose = vi.fn<BobChooseSaveFile>().mockResolvedValueOnce(write).mockResolvedValueOnce(null);
    expect(await service.downloadReport(RUN_ID, choose)).toEqual({ ok: true, saved: true });
    expect(choose).toHaveBeenCalledWith('bob-report-acme-io-pricing-2026-12-17.md');
    expect(write).toHaveBeenCalledExactlyOnceWith('# Report');
    expect(await service.downloadReport(RUN_ID, choose)).toEqual({ ok: true, saved: false });
    expect(write).toHaveBeenCalledTimes(1);
    expect(bobReportFileName('acme.io', '2026-12-17')).toBe('bob-report-acme-io-2026-12-17.md');
  });

  it('requires the report session to remain current when it offers and completes a save', async () => {
    const report = { status: 'ok', url: 'https://site.example', createdAt: '2026-12-17', reportMarkdown: '# Report' };
    const scope = { key: 'srv|u1' as string | null };
    const getRun = vi
      .fn()
      .mockImplementationOnce(async () => {
        scope.key = null;
        return report;
      })
      .mockResolvedValue(report);
    const write = vi.fn(async () => {});
    const choose = vi.fn<BobChooseSaveFile>(async () => {
      scope.key = null;
      return write;
    });
    const { service } = serviceWith({ getRun }, scope);

    expect(await service.downloadReport(RUN_ID, choose)).toMatchObject({ ok: false, kind: 'signed-out' });
    expect(choose).not.toHaveBeenCalled();

    scope.key = 'srv|u1';
    expect(await service.downloadReport(RUN_ID, choose)).toMatchObject({ ok: false, kind: 'signed-out' });
    expect(choose).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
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

  it('validates history, change and delete payloads before any request', async () => {
    const listHistory = vi.fn();
    const updateRun = vi.fn();
    const deleteRun = vi.fn();
    const { service } = serviceWith({ listHistory, updateRun, deleteRun }, { key: 'srv|u1' });
    expect((await service.history({ list: 'all' })).ok).toBe(false);
    expect(
      (await service.history({ list: 'archived', cursor: { before: '2026-12-10T00:00:00.000Z', exclude: [] } })).ok
    ).toBe(false);
    expect((await service.history({ list: 'recent', cursor: { before: 'yesterday', exclude: [] } })).ok).toBe(false);
    expect((await service.history({ list: 'recent', token: 't' })).ok).toBe(false);
    expect((await service.updateRun({ id: RUN_ID })).ok).toBe(false);
    expect((await service.updateRun({ id: 'nope', favorite: true })).ok).toBe(false);
    expect((await service.updateRun({ id: RUN_ID, favorite: 'yes' })).ok).toBe(false);
    expect((await service.deleteRun('nope')).ok).toBe(false);
    expect(listHistory).not.toHaveBeenCalled();
    expect(updateRun).not.toHaveBeenCalled();
    expect(deleteRun).not.toHaveBeenCalled();
  });

  it('passes valid history, change and delete calls through, and answers failures as results', async () => {
    const page = { rows: [], cursor: null };
    const listHistory = vi.fn().mockResolvedValue(page);
    const updateRun = vi.fn().mockRejectedValue(new BobApiError('refused', 'Favorites is full.', 409));
    const deleteRun = vi.fn().mockResolvedValue(undefined);
    const { service } = serviceWith({ listHistory, updateRun, deleteRun }, { key: 'srv|u1' });
    expect(await service.history({ list: 'recent' })).toEqual({ ok: true, page });
    expect(listHistory).toHaveBeenCalledWith('recent', undefined);
    expect(await service.updateRun({ id: RUN_ID, favorite: true })).toEqual({
      ok: false,
      kind: 'refused',
      error: 'Favorites is full.',
    });
    expect(updateRun).toHaveBeenCalledWith(RUN_ID, { favorite: true });
    expect(await service.deleteRun(RUN_ID)).toEqual({ ok: true });
    expect(await serviceWith(null, { key: null }).service.history({ list: 'recent' })).toMatchObject({
      ok: false,
      kind: 'signed-out',
    });
  });

  it('stops every poll on a scope change', () => {
    const { service, poller, comparisonPoller } = serviceWith({}, { key: 'srv|u1' });
    service.scopeChanged('account-switched');
    expect(poller.stopAll).toHaveBeenCalledWith('account-switched');
    expect(comparisonPoller.stopAll).toHaveBeenCalledWith('account-switched');
  });

  it('starts a comparison under three distinct minted ids, billed to the selected account', async () => {
    const startComparison = vi.fn().mockResolvedValue(undefined);
    const { service, comparisonPoller } = serviceWith({ startComparison }, { key: 'srv|u1' });
    const result = await service.compareStart({ you: ' acme.io ', them: 'rival.io' });
    if (!result.ok) throw new Error(result.error);
    const sent = startComparison.mock.calls[0][0];
    expect(sent).toMatchObject({
      comparisonId: result.comparisonId,
      you: { url: 'acme.io' },
      them: { url: 'rival.io' },
      organizationId: 'org1',
    });
    expect(new Set([sent.comparisonId, sent.you.runId, sent.them.runId]).size).toBe(3);
    expect(comparisonPoller.watch).not.toHaveBeenCalled();
  });

  it('answers a refused comparison as a result, never throwing', async () => {
    const startComparison = vi.fn().mockRejectedValue(new BobApiError('refused', 'Not enough credits.'));
    const { service } = serviceWith({ startComparison }, { key: 'srv|u1' });
    expect(await service.compareStart({ you: 'acme.io', them: 'rival.io' })).toEqual({
      ok: false,
      kind: 'refused',
      error: 'Not enough credits.',
    });
    expect(await serviceWith(null, { key: null }).service.compareStart({ you: 'a.io', them: 'b.io' })).toMatchObject({
      kind: 'signed-out',
    });
  });

  it('coalesces an accepted comparison read and retries only its initial visibility lag', async () => {
    vi.useFakeTimers();
    try {
      const notFound = new BobApiError('failed', 'Comparison not found.', 404);
      const comparison = { status: 'reading' };
      const startComparison = vi.fn().mockResolvedValue(undefined);
      const getComparison = vi.fn().mockRejectedValueOnce(notFound).mockResolvedValueOnce(comparison);
      const { service } = serviceWith({ startComparison, getComparison }, { key: 'srv|u1' });
      const accepted = await service.compareStart({ you: 'acme.io', them: 'rival.io' });
      if (!accepted.ok) throw new Error(accepted.error);
      const reads = Promise.all([
        service.compareRead(accepted.comparisonId),
        service.compareRead(accepted.comparisonId),
      ]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await reads).toEqual([
        { ok: true, comparison },
        { ok: true, comparison },
      ]);
      expect(getComparison).toHaveBeenCalledTimes(2);
      expect(startComparison).toHaveBeenCalledTimes(1);

      getComparison.mockRejectedValueOnce(notFound);
      expect(await service.compareRead(accepted.comparisonId)).toEqual(notFound.toFailure());
      expect(getComparison).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a newly accepted comparison that remains missing', async () => {
    vi.useFakeTimers();
    try {
      const notFound = new BobApiError('failed', 'Comparison not found.', 404);
      const getComparison = vi.fn().mockRejectedValue(notFound);
      const { service } = serviceWith(
        { startComparison: vi.fn().mockResolvedValue(undefined), getComparison },
        { key: 'srv|u1' }
      );
      const accepted = await service.compareStart({ you: 'acme.io', them: 'rival.io' });
      if (!accepted.ok) throw new Error(accepted.error);
      const read = service.compareRead(accepted.comparisonId);
      await vi.runAllTimersAsync();
      expect(await read).toEqual(notFound.toFailure());
      expect(getComparison).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry auth failures or missing reads opened after the acceptance window', async () => {
    vi.useFakeTimers();
    try {
      const signedOut = new BobApiError('signed-out', 'You are signed out.', 401);
      const notFound = new BobApiError('failed', 'Comparison not found.', 404);
      const getComparison = vi.fn().mockRejectedValueOnce(signedOut).mockRejectedValueOnce(notFound);
      const { service } = serviceWith(
        { startComparison: vi.fn().mockResolvedValue(undefined), getComparison },
        { key: 'srv|u1' }
      );
      const initial = await service.compareStart({ you: 'acme.io', them: 'rival.io' });
      if (!initial.ok) throw new Error(initial.error);
      expect(await service.compareRead(initial.comparisonId)).toEqual(signedOut.toFailure());
      const reopened = await service.compareStart({ you: 'acme.io', them: 'rival.io' });
      if (!reopened.ok) throw new Error(reopened.error);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await service.compareRead(reopened.comparisonId)).toEqual(notFound.toFailure());
      expect(getComparison).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects comparison payloads that fail validation before any request', async () => {
    const startComparison = vi.fn();
    const getComparison = vi.fn();
    const getCompareCandidates = vi.fn();
    const { service, comparisonPoller } = serviceWith(
      { startComparison, getComparison, getCompareCandidates },
      { key: 'srv|u1' }
    );
    expect((await service.compareStart({ you: 'acme.io' })).ok).toBe(false);
    expect((await service.compareStart({ you: 'acme.io', them: '  ' })).ok).toBe(false);
    expect((await service.compareStart({ you: 'a.io', them: 'b.io', organizationId: 'x' })).ok).toBe(false);
    expect((await service.compareRead('nope')).ok).toBe(false);
    expect((await service.compareCandidates({ runId: RUN_ID })).ok).toBe(false);
    expect((await service.compareWatch(42)).ok).toBe(false);
    service.compareUnwatch('nope');
    expect(startComparison).not.toHaveBeenCalled();
    expect(getComparison).not.toHaveBeenCalled();
    expect(getCompareCandidates).not.toHaveBeenCalled();
    expect(comparisonPoller.watch).not.toHaveBeenCalled();
    expect(comparisonPoller.unwatch).not.toHaveBeenCalled();
  });

  it('watches and unwatches a comparison on its own poller', async () => {
    const { service, poller, comparisonPoller } = serviceWith({}, { key: 'srv|u1' });
    expect(await service.compareWatch(RUN_ID)).toEqual({ ok: true });
    service.compareUnwatch(RUN_ID);
    expect(comparisonPoller.watch).toHaveBeenCalledWith(RUN_ID, expect.anything());
    expect(comparisonPoller.unwatch).toHaveBeenCalledWith(RUN_ID);
    expect(poller.watch).not.toHaveBeenCalled();
  });
});
