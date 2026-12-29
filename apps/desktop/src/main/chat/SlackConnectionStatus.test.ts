import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SlackConnectionStatus } from './SlackConnectionStatus';

const status = (value: string) => ({ status: value, workspaceName: null, toolCount: 0 });

describe('SlackConnectionStatus', () => {
  const get = vi.fn();
  let account: string | null;
  let now: number;
  const debug = vi.fn();
  const create = () =>
    new SlackConnectionStatus({
      getApiClient: () => ({ get }) as never,
      getAccountKey: () => account,
      logger: { debug },
      now: () => now,
    });

  beforeEach(() => {
    vi.resetAllMocks();
    account = 'env/u1';
    now = 1_000_000;
    get.mockResolvedValue(status('connected'));
  });

  it('is false until the server has answered, then follows the answer', async () => {
    const connection = create();
    expect(connection.connected()).toBe(false);
    await connection.refresh();
    expect(connection.connected()).toBe(true);
  });

  it.each(['not_connected', 'needs_reconnect'])('is false for a %s link', async value => {
    get.mockResolvedValue(status(value));
    const connection = create();
    await connection.refresh();
    expect(connection.connected()).toBe(false);
  });

  it('asks nothing while signed out', async () => {
    account = null;
    const connection = create();
    await connection.refresh();
    expect(connection.connected()).toBe(false);
    expect(get).not.toHaveBeenCalled();
  });

  it('asks again only once the answer is stale, so a disconnect is picked up', async () => {
    const connection = create();
    await connection.refresh();
    connection.connected();
    expect(get).toHaveBeenCalledTimes(1);

    get.mockResolvedValue(status('not_connected'));
    now += 60_000;
    expect(connection.connected()).toBe(true);
    await vi.waitFor(() => expect(connection.connected()).toBe(false));
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("never carries one account's answer to another", async () => {
    const connection = create();
    await connection.refresh();
    get.mockResolvedValue(status('not_connected'));
    account = 'env/u2';
    expect(connection.connected()).toBe(false);
  });

  it('drops an answer that lands after the account changed', async () => {
    let answer: (value: unknown) => void = () => undefined;
    get.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
    const connection = create();
    const asking = connection.refresh();
    account = 'env/u2';
    answer(status('connected'));
    await asking;
    account = 'env/u1';
    expect(connection.connected()).toBe(false);
  });

  it('keeps the last known answer when a lookup fails', async () => {
    const connection = create();
    await connection.refresh();
    get.mockRejectedValue(new Error('Bearer abc'));
    await connection.refresh();
    expect(connection.connected()).toBe(true);
    expect(JSON.stringify(debug.mock.calls)).not.toContain('Bearer');
  });
});
