import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { Request } from 'express';
import { ConflictError } from '@bike4mind/common';
import { OAuthClientModel, AdminAuditLogModel, updateOAuthClient } from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../database/src/__test__/createMongoServer';
import { recordAdminActionFromRequest } from '../utils/adminAudit';
import { mutatePreviewOAuthCallback } from './previewOAuthCallbackService';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let replSet: Awaited<ReturnType<typeof createMongoReplSet>>;
const clientId = 'b4m_sample_1234abcd';
const callbackUri = 'https://sample-pr-340.apps.example.test/api/auth/callback/provider';
const otherUri = 'https://sample-pr-341.apps.example.test/api/auth/callback/provider';
const baseUri = 'https://app.example.test/callback';
const seed = (redirectUris = [baseUri]) =>
  OAuthClientModel.create({
    clientId,
    name: 'Sample',
    clientSecretHash: 'synthetic-hash',
    redirectUris,
    isActive: true,
  });
const request = {
  user: { id: 'owner-1', username: 'sample', name: 'Sample', isAdmin: false },
  apiKeyInfo: { keyId: 'key-1' },
  headers: {},
  url: '/api/v1/preview-oauth/callbacks/340',
  requestId: 'request-1',
  socket: { remoteAddress: '127.0.0.1' },
} as unknown as Parameters<typeof recordAdminActionFromRequest>[0] & Request;
type Mutation = Parameters<Parameters<typeof mutatePreviewOAuthCallback>[1]>[0];
const audit = async (result: Mutation, operation: 'put' | 'delete' = 'put', uri = callbackUri) => {
  const entry = await recordAdminActionFromRequest(request, {
    action: operation === 'put' ? 'oauth_client.preview_callback_added' : 'oauth_client.preview_callback_removed',
    target: { kind: 'oauthClient', id: result.clientDbId, displayName: clientId },
    summary: 'Preview callback membership confirmed',
    details: {
      clientId,
      prNumber: uri === otherUri ? '341' : '340',
      callbackUri: uri,
      operation,
      changed: result.changed,
    },
  });
  if (!entry) throw new Error('Missing strict audit');
  return entry;
};
const mutate = (operation: 'put' | 'delete', uri = callbackUri) =>
  mutatePreviewOAuthCallback({ clientId, callbackUri: uri, operation }, result => audit(result, operation, uri));
const storedUris = async () => (await OAuthClientModel.findOne({ clientId }).lean())?.redirectUris;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
};

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false, monitorCommands: true });
  await settleAutoIndexBuilds(mongoose);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await mongoose.connection.dropDatabase();
});
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

// Release a held audit only after the overlapping writer reaches Mongo, rather than depending on a timer.
const raceHeldAudit = async (
  first: 'put' | 'delete',
  second: () => Promise<unknown>,
  requireNativeConflict = false
) => {
  const held = deferred();
  const release = deferred();
  const firstWrite = mutatePreviewOAuthCallback({ clientId, callbackUri, operation: first }, async result => {
    held.resolve();
    await release.promise;
    return audit(result, first);
  });
  await held.promise;
  const started = deferred();
  const driver = mongoose.connection.getClient();
  let requestId: number | undefined;
  let nativeConflict = false;
  const listener = (event: { requestId: number; command: Record<string, unknown> }) => {
    if (
      event.command.update === OAuthClientModel.collection.name ||
      event.command.findAndModify === OAuthClientModel.collection.name
    ) {
      requestId ??= event.requestId;
      if (!requireNativeConflict) started.resolve();
    }
  };
  const succeeded = (event: { requestId: number; reply: { writeErrors?: { code: number }[] } }) => {
    if (event.requestId !== requestId) return;
    nativeConflict = event.reply.writeErrors?.some(error => error.code === 112) ?? false;
    started.resolve();
  };
  const failed = (event: { requestId: number; failure: { code?: number } }) => {
    if (event.requestId !== requestId) return;
    nativeConflict = event.failure.code === 112;
    started.resolve();
  };
  driver.on('commandStarted', listener);
  if (requireNativeConflict) {
    driver.on('commandSucceeded', succeeded);
    driver.on('commandFailed', failed);
  }
  const secondWrite = second();
  try {
    await started.promise;
    release.resolve();
    const results = await Promise.all([firstWrite, secondWrite]);
    if (requireNativeConflict) expect(nativeConflict).toBe(true);
    return results;
  } finally {
    release.resolve();
    driver.off('commandStarted', listener);
    driver.off('commandSucceeded', succeeded);
    driver.off('commandFailed', failed);
  }
};

describe('strict preview callback transactions on a real replica set', { retry: 0 }, () => {
  it('repeat_noop_is_strictly_audited', async () => {
    await seed();
    const first = await mutate('put');
    const second = await mutate('put');
    const third = await mutate('delete');
    const fourth = await mutate('delete');
    expect([first.changed, second.changed, third.changed, fourth.changed]).toEqual([true, false, true, false]);
    const entries = await AdminAuditLogModel.find().lean();
    expect(entries).toHaveLength(4);
    expect(new Set(entries.map(e => String(e._id)))).toEqual(
      new Set([first.auditId, second.auditId, third.auditId, fourth.auditId])
    );
    expect(entries[1]).toMatchObject({
      action: 'oauth_client.preview_callback_added',
      actor: { kind: 'apiKey', userId: 'owner-1', apiKeyId: 'key-1' },
      context: { requestId: 'request-1', source: 'api_key' },
      target: { kind: 'oauthClient' },
      details: { changed: false, callbackUri, prNumber: '340' },
    });
    expect(entries[3]).toMatchObject({
      action: 'oauth_client.preview_callback_removed',
      details: { changed: false, operation: 'delete' },
    });
    expect(JSON.stringify(entries)).not.toContain('synthetic-hash');
    expect(JSON.stringify(entries)).not.toContain(baseUri);
  });

  it('audit_failure_rolls_back_membership', async () => {
    await seed();
    const before = await OAuthClientModel.findOne({ clientId }).lean();
    await expect(
      mutatePreviewOAuthCallback({ clientId, callbackUri, operation: 'put' }, async result => {
        await audit(result);
        throw new Error('audit followup failed');
      })
    ).rejects.toThrow('audit followup failed');
    expect(await OAuthClientModel.findOne({ clientId }).lean()).toEqual(before);
    expect(await AdminAuditLogModel.countDocuments()).toBe(0);
  });

  it.each(['put', 'delete'] as const)('real_strict_audit_rejection_rolls_back_membership (%s)', async operation => {
    const originals = operation === 'put' ? [baseUri] : [baseUri, callbackUri];
    await seed(originals);
    vi.spyOn(AdminAuditLogModel, 'create').mockRejectedValueOnce(new Error('audit store unavailable'));
    await expect(mutate(operation)).rejects.toThrow('audit store unavailable');
    expect(await storedUris()).toEqual(originals);
    expect(await AdminAuditLogModel.countDocuments()).toBe(0);
  });

  it.each(['put', 'delete'] as const)('audit_failure_on_noop_cannot_confirm (%s)', async operation => {
    await seed(operation === 'put' ? [baseUri, callbackUri] : [baseUri]);
    const before = await OAuthClientModel.findOne({ clientId }).lean();
    await expect(
      mutatePreviewOAuthCallback({ clientId, callbackUri, operation }, async () => {
        throw new Error('audit unavailable');
      })
    ).rejects.toThrow('audit unavailable');
    expect(await OAuthClientModel.findOne({ clientId }).lean()).toEqual(before);
    await expect(
      mutatePreviewOAuthCallback({ clientId, callbackUri, operation }, async () => null as never)
    ).rejects.toThrow();
    expect(await AdminAuditLogModel.countDocuments()).toBe(0);
  });

  it('different_pr_concurrent_changes_survive', async () => {
    await seed();
    await Promise.all([mutate('put'), mutate('put', otherUri)]);
    expect(await storedUris()).toEqual(expect.arrayContaining([baseUri, callbackUri, otherUri]));
    await Promise.all([mutate('delete'), mutate('delete', otherUri)]);
    expect(await storedUris()).toEqual([baseUri]);
    expect(await AdminAuditLogModel.countDocuments()).toBe(4);
  });

  it.each(['put', 'delete'] as const)('opposing_and_noop_operations_serialize (%s)', async first => {
    await seed(first === 'put' ? [baseUri, callbackUri] : [baseUri]);
    const second = first === 'put' ? 'delete' : 'put';
    const [noop] = await raceHeldAudit(first, () => mutate(second), true);
    expect(noop).toMatchObject({ changed: false, present: first === 'put' });
    expect(await storedUris()).toEqual(second === 'put' ? [baseUri, callbackUri] : [baseUri]);
    expect(await AdminAuditLogModel.countDocuments()).toBe(2);
  });

  it('broad_admin_edit_cannot_be_lost', async () => {
    const doc = await seed([baseUri, callbackUri]);
    const legacy = 'http://legacy.example.test/callback';
    await raceHeldAudit('put', () => updateOAuthClient(doc.id, { redirectUris: [baseUri, callbackUri, otherUri] }));
    await OAuthClientModel.updateOne({ clientId }, { $addToSet: { redirectUris: legacy } });
    await mutate('delete');
    expect(await storedUris()).toEqual([baseUri, otherUri, legacy]);
  });

  it('broad_admin_change_after_snapshot_is_preserved_on_native_retry', async () => {
    const legacy = 'http://legacy.example.test/callback';
    const doc = await seed([baseUri, legacy]);
    const snapshotRead = deferred();
    const release = deferred();
    const findOne = OAuthClientModel.findOne.bind(OAuthClientModel);
    const spy = vi.spyOn(OAuthClientModel, 'findOne').mockImplementationOnce((...args: Parameters<typeof findOne>) => {
      const query = findOne(...args);
      const exec = query.exec.bind(query);
      vi.spyOn(query, 'exec').mockImplementationOnce(async () => {
        const result = await exec();
        snapshotRead.resolve();
        await release.promise;
        return result;
      });
      return query;
    });
    const pending = mutate('put');
    try {
      await snapshotRead.promise;
      await updateOAuthClient(doc.id, {
        redirectUris: [baseUri, legacy, otherUri],
        allowedScopes: ['openid', 'email'],
      });
      release.resolve();
      expect(await pending).toMatchObject({ changed: true, present: true });
    } finally {
      release.resolve();
      spy.mockRestore();
    }
    expect(await storedUris()).toEqual([baseUri, legacy, otherUri, callbackUri]);
    expect((await OAuthClientModel.findOne({ clientId }).lean())?.allowedScopes).toEqual(['openid', 'email']);
    expect(await AdminAuditLogModel.countDocuments()).toBe(1);
  });

  it('capacity_race_cannot_exceed_twenty', async () => {
    const originals = Array.from({ length: 19 }, (_, i) => `https://app${i}.example.test/callback`);
    await seed(originals);
    const results = await Promise.allSettled([mutate('put'), mutate('put', otherUri)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const failure = results.find(r => r.status === 'rejected');
    expect(failure?.status === 'rejected' && failure.reason).toBeInstanceOf(ConflictError);
    expect(await storedUris()).toHaveLength(20);
    expect(await storedUris()).toEqual(expect.arrayContaining(originals));
    expect(await AdminAuditLogModel.countDocuments()).toBe(1);
  });

  it('unknown_commit_failure_has_no_success_receipt', async () => {
    await seed();
    const transact = mongoose.connection.transaction.bind(mongoose.connection);
    const unknown = Object.assign(new Error('indeterminate commit'), {
      errorLabels: ['UnknownTransactionCommitResult'],
    });
    const spy = vi
      .spyOn(mongoose.connection, 'transaction')
      .mockImplementationOnce(async (...args: Parameters<typeof transact>) => {
        await transact(...args);
        throw unknown;
      });
    await expect(mutate('put')).rejects.toBe(unknown);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await storedUris()).toContain(callbackUri);
  });

  it('exhausted_native_transient_retries_cannot_confirm', async () => {
    await seed();
    const conflict = Object.assign(new Error('native conflict'), { errorLabels: ['TransientTransactionError'] });
    const spy = vi.spyOn(mongoose.connection, 'transaction').mockRejectedValue(conflict);
    await expect(mutate('put')).rejects.toBe(conflict);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await storedUris()).toEqual([baseUri]);
    expect(await AdminAuditLogModel.countDocuments()).toBe(0);
  });
});
