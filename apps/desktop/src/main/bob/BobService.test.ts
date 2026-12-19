import { describe, expect, it, vi } from 'vitest';
import { BobApiError, type BobApiClient } from './BobApiClient';
import type { BobComparisonPoller } from './BobComparisonPoller';
import type { BobRunPoller } from './BobRunPoller';
import { BobService } from './BobService';

const RUN_ID = '0b9e3c1a-4f7d-4c2e-9a1b-2d3e4f5a6b7c';

function serviceWith(client: Partial<Record<keyof BobApiClient, unknown>> | null, scope: { key: string | null }) {
  const poller = { watch: vi.fn(async () => undefined), unwatch: vi.fn(), stopAll: vi.fn() };
  const comparisonPoller = { watch: vi.fn(async () => undefined), unwatch: vi.fn(), stopAll: vi.fn() };
  const payer = vi.fn(async () => ({ organization_id: 'org1' as string | null }));
  const service = new BobService({
    client: () => client as unknown as BobApiClient | null,
    scopeKey: () => scope.key,
    payer,
    poller: poller as unknown as BobRunPoller,
    comparisonPoller: comparisonPoller as unknown as BobComparisonPoller,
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
