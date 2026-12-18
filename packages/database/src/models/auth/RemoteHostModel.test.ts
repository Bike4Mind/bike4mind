import { describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { MAX_REMOTE_HOSTS_PER_USER, RemoteHostModel, remoteHostRepository } from './RemoteHostModel';
import { setupMongoTest } from '../../__test__/utils';

setupMongoTest();

const USER_A = new mongoose.Types.ObjectId().toString();
const USER_B = new mongoose.Types.ObjectId().toString();
const HOST_ID = '3f1c2a9e-8b7d-4c6e-9a5f-1d2e3c4b5a69';
const KEY = 'A'.repeat(43);

const registration = (overrides: Record<string, unknown> = {}) => ({
  userId: USER_A,
  hostId: HOST_ID,
  name: 'Work laptop',
  platform: 'macos' as const,
  hostVersion: '1.4.0',
  relayEnabled: true,
  publicKey: KEY,
  ...overrides,
});

describe('RemoteHostRepository', () => {
  it('survives two concurrent first registers of one machine', async () => {
    await RemoteHostModel.createIndexes();
    const results = await Promise.all([
      remoteHostRepository.register(registration()),
      remoteHostRepository.register(registration({ name: 'Second' })),
    ]);
    expect(results).toEqual([{ outcome: 'registered' }, { outcome: 'registered' }]);
    expect(await RemoteHostModel.countDocuments({})).toBe(1);
  });

  it('register is idempotent per (user, host) and refreshes every field and lastSeenAt', async () => {
    await remoteHostRepository.register(registration());
    const first = await remoteHostRepository.findForUser(USER_A, HOST_ID);
    await new Promise(resolve => setTimeout(resolve, 5));
    await remoteHostRepository.register(registration({ name: 'Renamed', relayEnabled: false, hostVersion: '1.5.0' }));

    expect(await RemoteHostModel.countDocuments({})).toBe(1);
    const second = await remoteHostRepository.findForUser(USER_A, HOST_ID);
    expect(second).toMatchObject({ name: 'Renamed', relayEnabled: false, hostVersion: '1.5.0', publicKey: KEY });
    expect(second!.lastSeenAt.getTime()).toBeGreaterThan(first!.lastSeenAt.getTime());
    expect(second!.createdAt.getTime()).toBe(first!.createdAt.getTime());
  });

  it('clears a key the host no longer reports', async () => {
    await remoteHostRepository.register(registration());
    await remoteHostRepository.register(registration({ publicKey: undefined }));
    expect((await remoteHostRepository.findForUser(USER_A, HOST_ID))?.publicKey).toBeUndefined();
  });

  it('keeps the same hostId under two accounts apart', async () => {
    await remoteHostRepository.register(registration());
    await remoteHostRepository.register(registration({ userId: USER_B, name: 'Other account' }));

    expect(await RemoteHostModel.countDocuments({})).toBe(2);
    expect((await remoteHostRepository.findForUser(USER_A, HOST_ID))?.name).toBe('Work laptop');
    expect(await remoteHostRepository.removeForUser(USER_B, HOST_ID)).toBe(true);
    expect(await remoteHostRepository.findForUser(USER_A, HOST_ID)).not.toBeNull();
  });

  it('refuses a new machine past the per-account cap but still refreshes an existing one', async () => {
    const hostIds = Array.from(
      { length: MAX_REMOTE_HOSTS_PER_USER },
      (_, index) => `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`
    );
    await RemoteHostModel.insertMany(
      hostIds.map(hostId => ({ ...registration({ hostId }), userId: USER_A, lastSeenAt: new Date() }))
    );

    expect(await remoteHostRepository.register(registration())).toEqual({ outcome: 'limitReached' });
    expect(await remoteHostRepository.register(registration({ hostId: hostIds[0] }))).toEqual({
      outcome: 'registered',
    });
    expect(await remoteHostRepository.register(registration({ userId: USER_B }))).toEqual({ outcome: 'registered' });
  });

  it('lists only the caller, most recently seen first', async () => {
    const older = '11111111-1111-4111-8111-111111111111';
    await remoteHostRepository.register(registration({ hostId: older }));
    await new Promise(resolve => setTimeout(resolve, 5));
    await remoteHostRepository.register(registration());
    await remoteHostRepository.register(registration({ userId: USER_B, hostId: older }));

    expect((await remoteHostRepository.listForUser(USER_A)).map(host => host.hostId)).toEqual([HOST_ID, older]);
  });

  it('treats a non-ObjectId owner as owning nothing', async () => {
    expect(await remoteHostRepository.findForUser('not-an-id', HOST_ID)).toBeNull();
    expect(await remoteHostRepository.listForUser('not-an-id')).toEqual([]);
    expect(await remoteHostRepository.removeForUser('not-an-id', HOST_ID)).toBe(false);
    await expect(remoteHostRepository.register(registration({ userId: 'not-an-id' }))).rejects.toThrow(/ObjectId/);
  });

  it('declares the unique (userId, hostId) index', async () => {
    await RemoteHostModel.createIndexes();
    const indexes = await RemoteHostModel.collection.indexes();
    expect(indexes.find(index => index.name === 'userId_1_hostId_1')).toMatchObject({ unique: true });
  });
});
