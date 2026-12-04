import { describe, expect, it, vi } from 'vitest';
import { AppSessionFactory, type AppSessionPort } from './appSessions';
import { appPartition, appSlot, parseAppSlotKey, scopeTagOf } from './appSlot';
import { appId } from './__tests__/support';

const TAG = scopeTagOf('environment-a|account-a');
const ONE = appSlot(TAG, appId('app-one'));
const TWO = appSlot(TAG, appId('app-two'));

function fakeSession(): AppSessionPort {
  return { clearData: vi.fn(async () => undefined) };
}

describe('app slots', () => {
  it('give the same app id its own partition per account and environment', () => {
    const elsewhere = appSlot(scopeTagOf('environment-b|account-a'), appId('app-one'));
    expect(appPartition(ONE)).toMatch(/^persist:app-[0-9a-f]{16}-app-one$/);
    expect(appPartition(elsewhere)).not.toBe(appPartition(ONE));
    expect(parseAppSlotKey(ONE.key)).toEqual(ONE);
    // The scope key itself never appears in a name on disk.
    expect(ONE.key).not.toContain('account-a');
  });

  it('read back only keys they wrote', () => {
    for (const key of ['app-one', `app-${TAG}`, `app-${TAG}-../x`, `app-${TAG.toUpperCase()}-app-one`, '../app']) {
      expect(parseAppSlotKey(key)).toBeNull();
    }
  });
});

describe('AppSessionFactory', () => {
  it("creates each slot's own partition and hands it out only once its policy is in effect", async () => {
    const partitions: string[] = [];
    let finishConfigure = () => {};
    const configure = vi.fn(
      (_session: AppSessionPort, _appId: string) => new Promise<void>(resolve => (finishConfigure = resolve))
    );
    const factory = new AppSessionFactory({
      fromPartition: partition => {
        partitions.push(partition);
        return fakeSession();
      },
      configure,
    });

    const pending = factory.sessionFor(ONE);
    let resolved = false;
    void pending.then(() => (resolved = true));
    await Promise.resolve();
    expect(resolved).toBe(false);
    finishConfigure();
    const one = await pending;

    expect(configure).toHaveBeenCalledWith(one, 'app-one');
    expect(await factory.sessionFor(ONE)).toBe(one);
    expect(configure).toHaveBeenCalledTimes(1);
    expect(partitions).toEqual([appPartition(ONE)]);
  });

  it('does not keep a session whose policy failed to apply', async () => {
    const configure = vi.fn<(session: AppSessionPort, appId: string) => Promise<void>>();
    configure.mockRejectedValueOnce(new Error('proxy failed')).mockResolvedValue(undefined);
    const factory = new AppSessionFactory({ fromPartition: fakeSession, configure });

    await expect(factory.sessionFor(ONE)).rejects.toThrow('proxy failed');
    await expect(factory.sessionFor(ONE)).resolves.toBeDefined();
    expect(configure).toHaveBeenCalledTimes(2);
  });

  it("clears only the named slot's data", async () => {
    const sessions = new Map<string, AppSessionPort>();
    const factory = new AppSessionFactory({
      fromPartition: partition => {
        const session = fakeSession();
        sessions.set(partition, session);
        return session;
      },
      configure: async () => undefined,
    });
    await factory.sessionFor(ONE);
    await factory.sessionFor(TWO);

    await factory.clearData(ONE);

    expect(sessions.get(appPartition(ONE))?.clearData).toHaveBeenCalledTimes(1);
    expect(sessions.get(appPartition(TWO))?.clearData).not.toHaveBeenCalled();
  });
});
