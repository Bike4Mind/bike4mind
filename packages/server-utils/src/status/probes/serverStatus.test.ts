import { describe, expect, it } from 'vitest';
import { serverStatusProbe } from './serverStatus';
import { makeContext } from './__fixtures__/context';

describe('server.status', () => {
  it.each([
    ['live', { outcome: 'ok' }],
    ['maintenance', { outcome: 'fail', errorClass: 'maintenance' }],
    ['offline', { outcome: 'ok', pageNotice: 'offline' }],
    [null, { outcome: 'skipped' }],
  ] as const)('%s', async (value, expected) => {
    expect(await serverStatusProbe.run(makeContext({ serverStatus: value }))).toMatchObject(expected);
  });

  it('offline never reads as an outage', async () => {
    expect((await serverStatusProbe.run(makeContext({ serverStatus: 'offline' }))).outcome).not.toBe('fail');
  });
});
