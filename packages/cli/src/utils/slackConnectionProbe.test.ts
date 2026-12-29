import { describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../auth/ApiClient';

const debug = vi.hoisted(() => vi.fn());
vi.mock('./Logger', () => ({ logger: { debug } }));

import { isSlackConnected } from './slackConnectionProbe.js';

type Client = Pick<ApiClient, 'get'>;
const clientWith = (get: ReturnType<typeof vi.fn>) => ({ get }) as unknown as Client;
const status = (value: string) => ({ status: value, workspaceName: null, toolCount: 0 });

describe('isSlackConnected', () => {
  it.each([
    ['connected', true],
    ['needs_reconnect', false],
    ['not_connected', false],
  ])('answers for a %s link', async (value, expected) => {
    expect(await isSlackConnected(clientWith(vi.fn(async () => status(value))))).toBe(expected);
  });

  it('caches a yes per client, so another account asks for itself', async () => {
    const first = vi.fn(async () => status('connected'));
    const second = vi.fn(async () => status('not_connected'));
    const client = clientWith(first);

    expect(await isSlackConnected(client)).toBe(true);
    expect(await isSlackConnected(client)).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(await isSlackConnected(clientWith(second))).toBe(false);
  });

  it('hides the tools when the lookup fails, asks again next time and logs no detail', async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error('Bearer abc')).mockResolvedValueOnce(status('connected'));
    const client = clientWith(get);

    expect(await isSlackConnected(client)).toBe(false);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('Bearer');
    expect(await isSlackConnected(client)).toBe(true);
  });

  it('treats an unrecognized body as not connected', async () => {
    expect(await isSlackConnected(clientWith(vi.fn(async () => ({ status: 'yes' }))))).toBe(false);
  });
});
