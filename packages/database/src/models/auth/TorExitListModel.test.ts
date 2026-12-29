import { beforeEach, describe, expect, it } from 'vitest';
import { setupMongoTest } from '../../__test__/utils';
import { TorExitListModel, torExitListRepository as repo } from './TorExitListModel';

describe('torExitListRepository', () => {
  setupMongoTest();
  beforeEach(async () => {
    await TorExitListModel.deleteMany({});
  });

  it('knows nothing before the first good refresh, even after a failed one', async () => {
    expect(await repo.lookup('192.0.2.1')).toBeNull();
    await repo.recordFailure('HTTP 503', new Date(1000));
    expect(await repo.lookup('192.0.2.1')).toBeNull();
    expect(await repo.lastGoodCount()).toBe(0);
  });

  it('swaps the whole list on refresh', async () => {
    await repo.replace(['192.0.2.1', '192.0.2.2'], new Date(1000));
    await repo.replace(new Set(['192.0.2.2', '192.0.2.3', '192.0.2.4']), new Date(2000));

    expect(await repo.lookup('192.0.2.1')).toEqual({ listed: false, refreshedAt: new Date(2000) });
    expect(await repo.lookup('192.0.2.3')).toEqual({ listed: true, refreshedAt: new Date(2000) });
    expect(await repo.lastGoodCount()).toBe(3);
    expect(await TorExitListModel.countDocuments()).toBe(1);
  });

  it('keeps the entries and their age when a refresh fails, and clears the error on the next good one', async () => {
    await repo.replace(['192.0.2.1'], new Date(1000));
    await repo.recordFailure('HTTP 503', new Date(2000));
    expect(await repo.lookup('192.0.2.1')).toEqual({ listed: true, refreshedAt: new Date(1000) });
    expect(await TorExitListModel.findOne().lean()).toMatchObject({ count: 1, lastError: 'HTTP 503' });

    await repo.replace(['192.0.2.1'], new Date(3000));
    expect(await TorExitListModel.findOne().lean()).not.toHaveProperty('lastError');
  });
});
