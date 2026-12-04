import { describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { RevokedRemoteDeviceModel, revokedRemoteDeviceRepository } from './RevokedRemoteDeviceModel';
import { setupMongoTest } from '../../__test__/utils';

setupMongoTest();

const USER_A = new mongoose.Types.ObjectId().toString();
const USER_B = new mongoose.Types.ObjectId().toString();
const DEVICE_ID = '7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d';

describe('RevokedRemoteDeviceRepository', () => {
  it('revoke is idempotent and keeps the first revokedAt', async () => {
    await revokedRemoteDeviceRepository.revoke(USER_A, DEVICE_ID);
    const [first] = await revokedRemoteDeviceRepository.listForUser(USER_A);
    await new Promise(resolve => setTimeout(resolve, 5));
    await revokedRemoteDeviceRepository.revoke(USER_A, DEVICE_ID);

    expect(await RevokedRemoteDeviceModel.countDocuments({})).toBe(1);
    const [second] = await revokedRemoteDeviceRepository.listForUser(USER_A);
    expect(second!.revokedAt.getTime()).toBe(first!.revokedAt.getTime());
  });

  it('survives two concurrent first revokes', async () => {
    await RevokedRemoteDeviceModel.createIndexes();
    await Promise.all([
      revokedRemoteDeviceRepository.revoke(USER_A, DEVICE_ID),
      revokedRemoteDeviceRepository.revoke(USER_A, DEVICE_ID),
    ]);
    expect(await RevokedRemoteDeviceModel.countDocuments({})).toBe(1);
  });

  it('is scoped per account', async () => {
    await revokedRemoteDeviceRepository.revoke(USER_A, DEVICE_ID);
    expect(await revokedRemoteDeviceRepository.isRevoked(USER_A, DEVICE_ID)).toBe(true);
    expect(await revokedRemoteDeviceRepository.isRevoked(USER_B, DEVICE_ID)).toBe(false);
    expect(await revokedRemoteDeviceRepository.listForUser(USER_B)).toEqual([]);
  });

  it('lists newest first', async () => {
    const older = '11111111-1111-4111-8111-111111111111';
    await revokedRemoteDeviceRepository.revoke(USER_A, older);
    await new Promise(resolve => setTimeout(resolve, 5));
    await revokedRemoteDeviceRepository.revoke(USER_A, DEVICE_ID);
    expect((await revokedRemoteDeviceRepository.listForUser(USER_A)).map(row => row.deviceId)).toEqual([
      DEVICE_ID,
      older,
    ]);
  });

  it('fails closed for an owner id that cannot exist', async () => {
    expect(await revokedRemoteDeviceRepository.isRevoked('not-an-id', DEVICE_ID)).toBe(true);
    await expect(revokedRemoteDeviceRepository.revoke('not-an-id', DEVICE_ID)).rejects.toThrow(/ObjectId/);
  });
});
