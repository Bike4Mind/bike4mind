import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { UsageEvent, UsageEventRepository, usageEventRepository } from './UsageEventModel';
import { CreditLot } from './CreditLotModel';
import { User } from '../auth/UserModel';
import { Organization } from '../infra/admin/OrganizationModel';
import { CreditHolderType, IUsageEventInput } from '@bike4mind/common';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
  await UsageEvent.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await UsageEvent.deleteMany({});
});

const baseEvent: IUsageEventInput = {
  requestId: 'quest-1',
  userId: 'user-1',
  ownerId: 'user-1',
  ownerType: CreditHolderType.User,
  sessionId: 'session-1',
  feature: 'chat',
  provider: 'bedrock',
  model: 'claude-sonnet-4-5',
  inputTokens: 1000,
  outputTokens: 500,
  cachedInputTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0.01,
  creditsCharged: 50,
  status: 'ok',
};

const record = (overrides: Partial<IUsageEventInput> = {}) =>
  usageEventRepository.record({ ...baseEvent, ...overrides });

describe('UsageEventRepository', () => {
  describe('record', () => {
    it('persists run lineage as sent, leaving an absent purpose absent', async () => {
      const run = { runId: 'run-1', role: 'worker' as const, taskId: 'task-1', parentSessionId: 'root-session' };
      const doc = await record({ feature: 'completion_api', run });

      const stored = await UsageEvent.findById(doc!.id).lean();
      expect(stored?.run).toEqual(run);
      expect(stored?.run).not.toHaveProperty('purpose');
    });

    it('rejects a run role outside the vocabulary', async () => {
      await expect(record({ run: { runId: 'run-1', role: 'boss' as unknown as 'root' } })).rejects.toThrow(/role/);
    });

    it('persists an event with all quantities and money fields', async () => {
      const doc = await record({
        providerInputTokens: 900,
        providerOutputTokens: 480,
        latencyMs: 1234,
      });

      expect(doc).not.toBeNull();
      expect(doc!.costUsd).toBe(0.01);
      expect(doc!.creditsCharged).toBe(50);
      expect(doc!.providerInputTokens).toBe(900);
      expect(doc!.createdAt).toBeInstanceOf(Date);
    });

    it('persists denormalized origin (source + apiKeyId) when provided', async () => {
      const doc = await record({ source: 'api', apiKeyId: 'key-123' });
      expect(doc!.source).toBe('api');
      expect(doc!.apiKeyId).toBe('key-123');
    });

    it('leaves origin unset when omitted (unclassified)', async () => {
      const doc = await record();
      expect(doc!.source).toBeUndefined();
      expect(doc!.apiKeyId).toBeUndefined();
    });

    it('persists prospective project attribution without populating historical rows', async () => {
      const attributed = await record({ projectId: 'project-1' });
      const unassigned = await record();
      expect((await UsageEvent.findById(attributed!.id).lean())!.projectId).toBe('project-1');
      expect((await UsageEvent.findById(unassigned!.id).lean())!.projectId).toBeUndefined();
    });

    it('round-trips the price stamp: source, string row id, rates and per-turn usage', async () => {
      // A string like every other id on this document, so a lean read matches what the type
      // promises and a fixture id that is not hex still records.
      const priceRowId = 'price-row-4';
      const doc = await record({
        priceSource: 'catalog',
        priceRowId,
        rates: { tierKey: 200_000, input: 2e-6, output: 12e-6, cacheRead: 2e-7, cacheWrite: 2.5e-6 },
        turnUsage: [
          { inputTokens: 900, outputTokens: 40, cacheReadTokens: 100, tierKey: 200_000 },
          { inputTokens: 250_000, outputTokens: 10, tierKey: 2_097_152 },
        ],
        turnUsageTruncated: true,
      });

      const stored = await UsageEvent.findById(doc!.id).lean();
      expect(stored!.priceSource).toBe('catalog');
      expect(stored!.priceRowId).toBe(priceRowId);
      expect(stored!.rates).toEqual({
        tierKey: 200_000,
        input: 2e-6,
        output: 12e-6,
        cacheRead: 2e-7,
        cacheWrite: 2.5e-6,
      });
      expect(stored!.turnUsage).toEqual([
        { inputTokens: 900, outputTokens: 40, cacheReadTokens: 100, tierKey: 200_000 },
        { inputTokens: 250_000, outputTokens: 10, tierKey: 2_097_152 },
      ]);
      expect(stored!.turnUsageTruncated).toBe(true);
    });

    it('leaves the price stamp absent on a row written without it (no empty turnUsage array)', async () => {
      const doc = await record();
      const stored = await UsageEvent.findById(doc!.id).lean();
      expect(stored!.priceSource).toBeUndefined();
      expect(stored!.priceRowId).toBeUndefined();
      expect(stored!.rates).toBeUndefined();
      expect(stored!.turnUsage).toBeUndefined();
      expect(stored!.turnUsageTruncated).toBeUndefined();
    });

    it('persists dataLakeId when provided (ingestion spend attribution)', async () => {
      const doc = await record({ feature: 'embedding', dataLakeId: 'lake-1' });
      expect(doc!.dataLakeId).toBe('lake-1');
    });

    it('leaves dataLakeId unset for non-lake events (query embeds, chat, etc.)', async () => {
      const doc = await record();
      expect(doc!.dataLakeId).toBeUndefined();
    });

    it('rejects an unknown feature', async () => {
      await expect(record({ feature: 'nonsense' as IUsageEventInput['feature'] })).rejects.toThrow();
    });

    it.each(['quest_export_summary', 'lake_inconsistency_detection'] as const)(
      'persists the %s operation in requestMeta and reads it back',
      async operation => {
        const doc = await record({ feature: 'operations', requestMeta: { operation, stopReason: 'end_turn' } });
        const stored = await UsageEvent.findById(doc!.id).lean();
        expect(stored!.requestMeta).toEqual({ operation, stopReason: 'end_turn' });
        expect(stored!.inputTokens).toBe(baseEvent.inputTokens);
        expect(stored!.outputTokens).toBe(baseEvent.outputTokens);
        expect(stored!.creditsCharged).toBe(baseEvent.creditsCharged);
        expect(stored!.costUsd).toBe(baseEvent.costUsd);
      }
    );

    it('persists how a cut-off turn ended, a zero included', async () => {
      const requestMeta = {
        stopCause: 'user_stop',
        endedInPhase: 'thinking',
        charsShown: 0,
        estimatedThinkingTokens: 1_200,
      } as const;
      const doc = await record({ requestMeta });
      const stored = await UsageEvent.findById(doc!.id).lean();
      expect(stored!.requestMeta).toEqual(requestMeta);
    });

    it('keeps a row with no operation valid, with or without requestMeta', async () => {
      const bare = await record();
      const stopOnly = await record({ requestId: 'quest-2', requestMeta: { stopReason: 'end_turn' } });
      const storedBare = await UsageEvent.findById(bare!.id).lean();
      const storedStopOnly = await UsageEvent.findById(stopOnly!.id).lean();
      expect(storedBare!.requestMeta).toBeUndefined();
      expect(storedStopOnly!.requestMeta).toEqual({ stopReason: 'end_turn' });
      expect(storedStopOnly!.requestMeta?.operation).toBeUndefined();
    });

    it('rejects an operation outside the vocabulary', async () => {
      await expect(
        record({ requestMeta: { operation: 'nonsense' as NonNullable<IUsageEventInput['requestMeta']>['operation'] } })
      ).rejects.toThrow();
    });
  });

  describe('userTokensSince', () => {
    it.each(['chat', 'completion_api'] as const)(
      'excludes unbilled %s timeout cache usage from quotas but retains its COGS',
      async feature => {
        await record({
          feature,
          status: 'timeout',
          inputTokens: 0,
          outputTokens: 0,
          providerInputTokens: 1000,
          providerOutputTokens: 100,
          cachedInputTokens: 30_000,
          cacheWriteTokens: 500,
          creditsCharged: 0,
          settledBasis: 'provider',
        });

        expect(await usageEventRepository.userTokensSince('user-1', new Date(Date.now() - 60_000))).toEqual({
          tokens: 0,
        });
        const cogs = await usageEventRepository.marginByModelDay();
        expect(cogs).toHaveLength(1);
        expect(cogs[0].cogsUsd).toBeCloseTo(baseEvent.costUsd, 12);
      }
    );

    it("counts a chat row's cache tokens once, as part of its inputTokens", async () => {
      await record({ feature: 'chat', inputTokens: 100, outputTokens: 50, cachedInputTokens: 20, cacheWriteTokens: 5 });

      const result = await usageEventRepository.userTokensSince('user-1', new Date(Date.now() - 60_000));

      expect(result.tokens).toBe(150);
    });

    it('adds the separate cache buckets of a non-chat row', async () => {
      await record({
        feature: 'completion_api',
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 20,
        cacheWriteTokens: 5,
      });

      const result = await usageEventRepository.userTokensSince('user-1', new Date(Date.now() - 60_000));

      expect(result.tokens).toBe(175);
    });

    it("sums the user's own events in the window and reports the oldest", async () => {
      const first = await record({ inputTokens: 100, outputTokens: 50 });
      await record({ inputTokens: 10, outputTokens: 1 });
      await record({ userId: 'user-2', ownerId: 'user-2', inputTokens: 9999 });

      const result = await usageEventRepository.userTokensSince('user-1', new Date(Date.now() - 60_000));

      expect(result.tokens).toBe(161);
      expect(result.oldestAt?.getTime()).toBe(first!.createdAt.getTime());
    });

    it('leaves out usage billed to an organization', async () => {
      await record({ inputTokens: 10, outputTokens: 0 });
      await record({ ownerId: 'org-1', ownerType: CreditHolderType.Organization, inputTokens: 5000 });

      const result = await usageEventRepository.userTokensSince('user-1', new Date(Date.now() - 60_000));

      expect(result.tokens).toBe(10);
    });

    it('ignores events before the window', async () => {
      await record({ inputTokens: 100 });
      // Raw driver update: mongoose timestamps make createdAt immutable via the model.
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 120_000) } });
      await record({ inputTokens: 7, outputTokens: 0 });

      const result = await usageEventRepository.userTokensSince('user-1', new Date(Date.now() - 60_000));

      expect(result.tokens).toBe(7);
    });

    it('reads zero for a user with no recent usage', async () => {
      expect(await usageEventRepository.userTokensSince('nobody', new Date(Date.now() - 60_000))).toEqual({
        tokens: 0,
      });
    });
  });

  describe('marginByModelDay', () => {
    it('groups cost and credits per provider/model per UTC day', async () => {
      await record({ costUsd: 0.01, creditsCharged: 50 });
      await record({ costUsd: 0.02, creditsCharged: 100 });
      await record({ model: 'gpt-4o', provider: 'openai', costUsd: 0.05, creditsCharged: 250 });

      const rows = await usageEventRepository.marginByModelDay();

      expect(rows).toHaveLength(2);
      const sonnet = rows.find(r => r.model === 'claude-sonnet-4-5');
      expect(sonnet).toMatchObject({ provider: 'bedrock', requests: 2 });
      expect(sonnet!.cogsUsd).toBeCloseTo(0.03, 10);
      expect(sonnet!.creditsCharged).toBe(150);
      expect(sonnet!.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('splits substituted traffic into its own row under the executed model', async () => {
      await record({ costUsd: 0.01, creditsCharged: 50 });
      await record({ costUsd: 0.002, creditsCharged: 50, executedProvider: 'openai', executedModel: 'gpt-4o-mini' });

      const rows = await usageEventRepository.marginByModelDay();

      expect(rows).toHaveLength(2);
      rows.forEach(r => expect(r).toMatchObject({ provider: 'bedrock', model: 'claude-sonnet-4-5' }));
      const substituted = rows.find(r => r.executedModel === 'gpt-4o-mini');
      expect(substituted).toMatchObject({ executedProvider: 'openai', requests: 1, creditsCharged: 50 });
      expect(substituted!.cogsUsd).toBeCloseTo(0.002, 10);
      const normal = rows.find(r => r.executedModel === 'claude-sonnet-4-5');
      expect(normal).toMatchObject({ executedProvider: 'bedrock', requests: 1 });
      expect(normal!.cogsUsd).toBeCloseTo(0.01, 10);
    });

    it('excludes events older than the since date', async () => {
      await record();
      const rows = await usageEventRepository.marginByModelDay(new Date(Date.now() + 60_000));
      expect(rows).toHaveLength(0);
    });
  });

  describe('marginByUser', () => {
    it('sorts worst margin (lowest credits per USD) first', async () => {
      // user-cheap pays 10 credits per $0.01 (1000 credits/$); user-rich pays 100 (10000 credits/$)
      await record({ userId: 'user-cheap', ownerId: 'user-cheap', costUsd: 0.01, creditsCharged: 10 });
      await record({ userId: 'user-rich', ownerId: 'user-rich', costUsd: 0.01, creditsCharged: 100 });

      const rows = await usageEventRepository.marginByUser();

      expect(rows.map(r => r.userId)).toEqual(['user-cheap', 'user-rich']);
      expect(rows[0]).toMatchObject({ requests: 1, creditsCharged: 10 });
    });

    it('excludes events outside the trailing window', async () => {
      await record();
      // Raw driver update: mongoose timestamps make createdAt immutable via the model.
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date('2020-01-01') } });
      const rows = await usageEventRepository.marginByUser(30);
      expect(rows).toHaveLength(0);
    });
  });

  describe('spendProfileByUsers', () => {
    const since = new Date('2026-10-01T00:00:00Z');
    const backdate = (requestId: string, createdAt: Date) =>
      UsageEvent.collection.updateOne({ requestId }, { $set: { createdAt } });

    it('counts the full cost once and finds the first and last spend across models', async () => {
      await record({ requestId: 'a1', userId: 'u1', model: 'm-big', creditsCharged: 40 });
      await record({ requestId: 'a2', userId: 'u1', model: 'm-big', creditsCharged: 10, writtenOffCredits: 5 });
      await record({ requestId: 'a3', userId: 'u1', model: 'm-small', creditsCharged: 3 });
      await record({ requestId: 'a4', userId: 'u1', model: 'm-small', creditsCharged: 0 });
      await record({ requestId: 'a5', userId: 'u1', model: 'm-old', creditsCharged: 99 });
      await record({ requestId: 'a6', userId: 'other', creditsCharged: 7 });
      await backdate('a1', new Date('2026-10-04T00:00:00Z'));
      await backdate('a2', since);
      await backdate('a3', new Date('2026-10-05T00:00:00Z'));
      await backdate('a4', new Date('2026-10-02T00:00:00Z'));
      await backdate('a5', new Date('2026-09-30T00:00:00Z'));

      const profiles = await usageEventRepository.spendProfileByUsers(['u1', 'nobody'], since);

      expect(Object.keys(profiles)).toEqual(['u1']);
      expect(profiles.u1.firstSpendAt).toEqual(since);
      expect(profiles.u1.lastSpendAt).toEqual(new Date('2026-10-05T00:00:00Z'));
      expect(profiles.u1.totalCredits).toBe(53);
      expect(profiles.u1.byModel).toEqual([
        { model: 'm-big', credits: 50, events: 2 },
        { model: 'm-small', credits: 3, events: 1 },
      ]);
    });

    it('keeps the largest models up to the cap', async () => {
      await record({ requestId: 'b1', userId: 'u1', model: 'm1', creditsCharged: 1 });
      await record({ requestId: 'b2', userId: 'u1', model: 'm2', creditsCharged: 2 });
      await record({ requestId: 'b3', userId: 'u1', model: 'm3', creditsCharged: 3 });
      const profiles = await usageEventRepository.spendProfileByUsers(['u1'], since, 2);
      expect(profiles.u1.byModel.map(m => m.model)).toEqual(['m3', 'm2']);
    });

    it('returns all model buckets when requested, merging legacy empty models and bounding the window', async () => {
      const until = new Date('2026-10-07T00:00:00Z');
      await record({ requestId: 'unrecorded', userId: 'u1', creditsCharged: 1.5 });
      await record({ requestId: 'empty', userId: 'u1', creditsCharged: 0.25 });
      await UsageEvent.collection.updateOne({ requestId: 'unrecorded' }, { $unset: { model: '' } });
      await UsageEvent.collection.updateOne({ requestId: 'empty' }, { $set: { model: '' } });
      await backdate('unrecorded', since);
      await backdate('empty', since);
      await record({ requestId: 'at-boundary', userId: 'u1', model: 'm-edge', creditsCharged: 2 });
      await backdate('at-boundary', until);
      await record({ requestId: 'future', userId: 'u1', model: 'm-future', creditsCharged: 100 });
      await backdate('future', new Date(until.getTime() + 1));

      const capped = await usageEventRepository.spendProfileByUsers(['u1'], since, 1, until);
      const full = await usageEventRepository.spendProfileByUsers(['u1'], since, 'all', until);

      expect(full.u1).toEqual({
        firstSpendAt: since,
        lastSpendAt: until,
        totalCredits: 3.75,
        byModel: [
          { model: 'm-edge', credits: 2, events: 1 },
          { model: null, credits: 1.75, events: 2 },
        ],
      });
      expect(capped.u1).toEqual({ ...full.u1, byModel: full.u1.byModel.slice(0, 1) });
    });

    it('keeps the same top models when equally funded aggregate rows arrive in a different order', async () => {
      const rows = ['m6', 'm2', 'm4', 'm1', 'm5', 'm3'].map(model => ({
        _id: { userId: 'u1', model },
        credits: 10,
        events: 1,
        firstAt: since,
        lastAt: since,
      }));
      const query = UsageEvent.aggregate<(typeof rows)[number]>([]);
      const execute = vi
        .spyOn(query, 'exec')
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce([...rows].reverse());
      const aggregate = vi.spyOn(UsageEvent, 'aggregate').mockReturnValue(query);
      try {
        const first = await usageEventRepository.spendProfileByUsers(['u1'], since);
        const second = await usageEventRepository.spendProfileByUsers(['u1'], since);
        expect(first.u1.byModel.map(entry => entry.model)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
        expect(second).toEqual(first);
        expect(execute).toHaveBeenCalledTimes(2);
      } finally {
        aggregate.mockRestore();
        execute.mockRestore();
      }
    });

    it('reads nothing for an empty id list', async () => {
      expect(await usageEventRepository.spendProfileByUsers([], since)).toEqual({});
    });
  });

  describe('creditsChargedInWindows', () => {
    const backdate = (requestId: string, createdAt: Date) =>
      UsageEvent.collection.updateOne({ requestId }, { $set: { createdAt } });

    it('sums the own usage of an account across overlapping windows, whoever paid, within both time bounds', async () => {
      const first = new Date('2026-10-01T00:00:00Z');
      const second = new Date('2026-10-04T00:00:00Z');
      const until = new Date('2026-10-07T00:00:00Z');
      const personal = { userId: 'u1', ownerId: 'u1' };
      await record({ ...personal, requestId: 'early', creditsCharged: 10, writtenOffCredits: 5 });
      await record({ ...personal, requestId: 'boundary', creditsCharged: 40 });
      await record({ ...personal, requestId: 'before', creditsCharged: 99 });
      await record({ ...personal, requestId: 'after', creditsCharged: 99 });
      await record({ ...personal, requestId: 'at-end', creditsCharged: 99 });
      const organization = { ownerId: 'org-1', ownerType: CreditHolderType.Organization };
      await record({ userId: 'u1', ...organization, requestId: 'org', creditsCharged: 12 });
      await record({ userId: 'member', ...organization, requestId: 'org-member', creditsCharged: 99 });
      await record({ ...personal, requestId: 'other-owner', ownerId: 'other', creditsCharged: 3 });
      await record({ ...personal, requestId: 'other-actor', userId: 'other', creditsCharged: 99 });
      await record({ requestId: 'write-off', userId: 'u2', ownerId: 'u2', creditsCharged: 7, writtenOffCredits: 7 });
      await backdate('early', first);
      await backdate('boundary', second);
      await backdate('before', new Date('2026-09-30T00:00:00Z'));
      await backdate('after', new Date('2026-10-08T00:00:00Z'));
      await backdate('at-end', until);
      for (const requestId of ['org', 'org-member', 'other-owner', 'other-actor', 'write-off']) {
        await backdate(requestId, new Date('2026-10-05T00:00:00Z'));
      }

      const charged = await usageEventRepository.creditsChargedInWindows(
        [
          { key: 'late', userId: 'u1', since: second },
          { key: 'early', userId: 'u1', since: first },
          { key: 'same-start', userId: 'u1', since: second },
          { key: 'written-off', userId: 'u2', since: first },
          { key: 'quiet', userId: 'u3', since: first },
          { key: 'empty', userId: 'u1', since: until },
        ],
        until
      );

      // 'org' and 'other-owner' are u1's own usage; 'org-member' and 'other-actor' are someone else's.
      expect(charged).toEqual({
        early: { credits: 60, organizationCredits: 12 },
        late: { credits: 55, organizationCredits: 12 },
        'same-start': { credits: 55, organizationCredits: 12 },
      });
    });

    it('reads nothing for no windows', async () => {
      expect(await usageEventRepository.creditsChargedInWindows([])).toEqual({});
    });
  });

  describe('monthlyCogsByProvider', () => {
    it('sums cost and token quantities per provider per month, newest first', async () => {
      await record({ inputTokens: 1000, outputTokens: 500, cachedInputTokens: 200 });
      await record({ inputTokens: 2000, outputTokens: 700, cachedInputTokens: 0 });
      await record({ provider: 'openai', model: 'gpt-4o', inputTokens: 10, outputTokens: 5 });

      const rows = await usageEventRepository.monthlyCogsByProvider();

      expect(rows).toHaveLength(2);
      const bedrock = rows.find(r => r.provider === 'bedrock');
      expect(bedrock).toMatchObject({
        requests: 2,
        inputTokens: 3000,
        outputTokens: 1200,
        cachedInputTokens: 200,
      });
      expect(bedrock!.month).toMatch(/^\d{4}-\d{2}$/);
    });

    it('attributes substituted rows to the executed provider', async () => {
      await record({ costUsd: 0.01 });
      await record({ costUsd: 0.01 });
      await record({ costUsd: 0.002, executedProvider: 'openai', executedModel: 'gpt-4o-mini' });

      const rows = await usageEventRepository.monthlyCogsByProvider();

      expect(rows).toHaveLength(2);
      const bedrock = rows.find(r => r.provider === 'bedrock');
      expect(bedrock!.requests).toBe(2);
      expect(bedrock!.cogsUsd).toBeCloseTo(0.02, 10);
      const openai = rows.find(r => r.provider === 'openai');
      expect(openai!.requests).toBe(1);
      expect(openai!.cogsUsd).toBeCloseTo(0.002, 10);
    });

    it('sums cacheWriteTokens', async () => {
      await record({ cacheWriteTokens: 300 });
      await record({ cacheWriteTokens: 50 });

      const rows = await usageEventRepository.monthlyCogsByProvider();

      expect(rows[0].cacheWriteTokens).toBe(350);
    });

    // Reconciliation invariant: providers invoice ALL traffic, so the COGS
    // baseline must include org-pool-billed and operational rows. A future
    // owner/feature filter here would silently understate recorded COGS.
    it('includes Organization-owned and operations-feature rows in the baseline', async () => {
      await record({ costUsd: 0.01 });
      await record({ costUsd: 0.02, ownerType: CreditHolderType.Organization, ownerId: 'org-1' });
      await record({ costUsd: 0.04, feature: 'operations', creditsCharged: 0 });

      const rows = await usageEventRepository.monthlyCogsByProvider();

      expect(rows).toHaveLength(1);
      expect(rows[0].requests).toBe(3);
      expect(rows[0].cogsUsd).toBeCloseTo(0.07, 10);
    });

    it('excludes rows older than the requested window', async () => {
      await record();
      // Raw driver update: mongoose timestamps make createdAt immutable via the model.
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date('2020-01-01') } });

      expect(await usageEventRepository.monthlyCogsByProvider(12)).toHaveLength(0);

      await record();
      const rows = await usageEventRepository.monthlyCogsByProvider(12);
      expect(rows).toHaveLength(1);
      expect(rows[0].requests).toBe(1);
    });

    // The bound is a UTC month start, so the oldest in-window month is whole rather
    // than truncated the way a rolling now - N*30d bound would leave it.
    it('bounds the window at the UTC start of the oldest in-window month', async () => {
      const now = new Date();
      const oldestMonthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));

      await record();
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: oldestMonthStart } });
      const included = await usageEventRepository.monthlyCogsByProvider(3);
      expect(included).toHaveLength(1);
      expect(included[0].month).toBe(oldestMonthStart.toISOString().slice(0, 7));

      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date(oldestMonthStart.getTime() - 1) } });
      expect(await usageEventRepository.monthlyCogsByProvider(3)).toHaveLength(0);
    });
  });

  describe('providerUnitsBreakdown', () => {
    const at = async (doc: { id: string } | null, iso: string) => {
      await UsageEvent.collection.updateOne(
        { _id: new mongoose.Types.ObjectId(doc!.id) },
        { $set: { createdAt: new Date(iso) } }
      );
    };
    const window = {
      provider: 'elevenlabs',
      from: new Date('2026-03-01T00:00:00Z'),
      to: new Date('2026-04-01T00:00:00Z'),
    };
    const tts = { feature: 'text_to_speech' as const, provider: 'elevenlabs', model: 'eleven_multilingual_v2' };

    it('sums units and requests per day, feature, model, user, key source and status', async () => {
      await at(await record({ ...tts, units: 100, keySource: 'platform' }), '2026-03-02T01:00:00Z');
      await at(await record({ ...tts, units: 50, keySource: 'platform' }), '2026-03-02T23:00:00Z');
      await at(await record({ ...tts, units: 7, keySource: 'user' }), '2026-03-02T05:00:00Z');
      await at(await record({ ...tts, units: 30, status: 'error' }), '2026-03-03T05:00:00Z');

      const rows = await usageEventRepository.providerUnitsBreakdown(window);

      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ day: '2026-03-02', keySource: 'platform', status: 'ok', requests: 2, units: 150 }),
          expect.objectContaining({ day: '2026-03-02', keySource: 'user', requests: 1, units: 7 }),
          expect.objectContaining({ day: '2026-03-03', keySource: null, status: 'error', requests: 1, units: 30 }),
        ])
      );
      expect(rows).toHaveLength(3);
      expect(rows.at(-1)!.day).toBe('2026-03-03');
      expect(rows[0]).toMatchObject({ feature: 'text_to_speech', model: 'eleven_multilingual_v2', userId: 'user-1' });
    });

    it('excludes other providers and rows outside [from, to)', async () => {
      await at(await record({ ...tts, units: 1 }), '2026-02-28T23:59:59Z');
      await at(await record({ ...tts, units: 2 }), '2026-04-01T00:00:00Z');
      await at(await record({ units: 3 }), '2026-03-10T00:00:00Z');
      await at(await record({ ...tts, units: 4 }), '2026-03-01T00:00:00Z');

      const rows = await usageEventRepository.providerUnitsBreakdown(window);

      expect(rows.map(r => r.units)).toEqual([4]);
    });

    it('buckets rows at the flat-priced default units apart', async () => {
      const sound = { feature: 'sound_effects' as const, provider: 'elevenlabs', model: 'elevenlabs' };
      await at(await record({ ...sound, units: 200 / 11 }), '2026-03-05T01:00:00Z');
      await at(await record({ ...sound, units: 200 / 11 }), '2026-03-05T02:00:00Z');
      await at(await record({ ...sound, units: 5 }), '2026-03-05T03:00:00Z');

      const rows = await usageEventRepository.providerUnitsBreakdown({ ...window, defaultUnits: 200 / 11 });

      expect(rows).toHaveLength(2);
      expect(rows.find(r => r.atDefaultUnits)).toMatchObject({ requests: 2 });
      expect(rows.find(r => !r.atDefaultUnits)).toMatchObject({ requests: 1, units: 5 });
    });

    it('counts a row without units as zero units', async () => {
      await at(await record({ ...tts }), '2026-03-05T00:00:00Z');

      const [row] = await usageEventRepository.providerUnitsBreakdown(window);

      expect(row).toMatchObject({ requests: 1, units: 0 });
    });
  });

  describe('settlementBreakdown', () => {
    it('keeps timeout requests without treating quota sentinels as local token estimates', async () => {
      await record({
        settledBasis: 'provider',
        status: 'timeout',
        inputTokens: 0,
        outputTokens: 0,
        providerInputTokens: 1000,
        providerOutputTokens: 700,
        creditsCharged: 0,
      });

      expect(await usageEventRepository.settlementBreakdown()).toEqual([
        expect.objectContaining({
          requests: 1,
          creditsCharged: 0,
          deltaSampleSize: 0,
          inputTokenDelta: 0,
          outputTokenDelta: 0,
        }),
      ]);
    });

    it('buckets by settledBasis and sums credits, write-offs, and token deltas', async () => {
      await record({
        settledBasis: 'provider',
        inputTokens: 1000,
        outputTokens: 500,
        providerInputTokens: 950,
        providerOutputTokens: 480,
        creditsCharged: 50,
        writtenOffCredits: 5,
      });
      await record({
        settledBasis: 'provider',
        inputTokens: 800,
        outputTokens: 400,
        providerInputTokens: 820,
        providerOutputTokens: 410,
        creditsCharged: 40,
      });
      await record({
        settledBasis: 'local',
        inputTokens: 300,
        outputTokens: 150,
        creditsCharged: 15,
        writtenOffCredits: 2,
      });
      // A turn cut off in a later call: its estimated thinking is not tokenizer drift.
      await record({
        settledBasis: 'provider',
        inputTokens: 100,
        outputTokens: 1_240,
        providerInputTokens: 100,
        providerOutputTokens: 40,
        creditsCharged: 0,
        requestMeta: { estimatedThinkingTokens: 1_200 },
      });
      // Provider reported input but not output (e.g. a stream that dropped before
      // completion): settledBasis stays 'local' since hasProviderUsage requires both.
      // The literal 0 is a partial report, not a real comparison point, so this row
      // must NOT contribute to the delta despite having a providerInputTokens value.
      await record({
        settledBasis: 'local',
        inputTokens: 300,
        outputTokens: 140,
        providerInputTokens: 290,
        providerOutputTokens: 0,
        creditsCharged: 10,
      });

      const rows = await usageEventRepository.settlementBreakdown();

      expect(rows).toHaveLength(2);
      const provider = rows.find(r => r.settledBasis === 'provider');
      expect(provider).toMatchObject({
        requests: 3,
        creditsCharged: 90,
        writtenOffCredits: 5,
        deltaSampleSize: 3,
      });
      // provider counts vs local estimate: (950-1000)+(820-800) = -30, (480-500)+(410-400) = -10
      expect(provider!.inputTokenDelta).toBe(-30);
      expect(provider!.outputTokenDelta).toBe(-10);

      const local = rows.find(r => r.settledBasis === 'local');
      expect(local).toMatchObject({
        requests: 2,
        creditsCharged: 25,
        writtenOffCredits: 2,
        // Neither local row has both provider counts as real positive values.
        deltaSampleSize: 0,
        inputTokenDelta: 0,
        outputTokenDelta: 0,
      });
    });

    it('excludes events with no settledBasis (rows predating the field)', async () => {
      await record();
      const rows = await usageEventRepository.settlementBreakdown();
      expect(rows).toHaveLength(0);
    });

    it('excludes events outside the trailing window', async () => {
      await record({ settledBasis: 'local' });
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date('2020-01-01') } });
      const rows = await usageEventRepository.settlementBreakdown(30);
      expect(rows).toHaveLength(0);
    });
  });

  describe('ownerUsageSummary', () => {
    const orgEvent = (overrides: Partial<IUsageEventInput> = {}) =>
      record({ ownerId: 'org-1', ownerType: CreditHolderType.Organization, ...overrides });

    it('reconciles persisted projects and Unassigned within the selected owner and period', async () => {
      await orgEvent({ projectId: 'p1', creditsCharged: 70 });
      await orgEvent({ creditsCharged: 30 });
      await orgEvent({ projectId: 'p2', creditsCharged: 5 });
      await orgEvent({ ownerId: 'other-org', projectId: 'p1', creditsCharged: 999 });
      const old = await orgEvent({ projectId: 'old', creditsCharged: 999 });
      await UsageEvent.collection.updateOne({ _id: old!._id }, { $set: { createdAt: new Date('2020-01-01') } });

      const summary = await usageEventRepository.ownerUsageSummary('org-1', CreditHolderType.Organization, 7);
      expect(summary.byProject).toMatchObject([
        { projectId: 'p1', creditsCharged: 70, requests: 1 },
        { projectId: null, creditsCharged: 30, requests: 1 },
        { projectId: 'p2', creditsCharged: 5, requests: 1 },
      ]);
      for (const rows of [summary.byProject, summary.byMember, summary.byModel, summary.overTime]) {
        expect(rows.reduce((sum, row) => sum + row.creditsCharged, 0)).toBe(summary.totals.creditsCharged);
      }
    });

    it('never exposes executed model fields', async () => {
      await orgEvent();
      await orgEvent({ executedProvider: 'openai', executedModel: 'gpt-4o-mini' });
      const summary = await usageEventRepository.ownerUsageSummary('org-1', CreditHolderType.Organization);
      expect(summary.byModel).toHaveLength(1);
      expect(summary.byModel[0].requests).toBe(2);
      expect(summary.byModel[0]).not.toHaveProperty('executedModel');
    });

    it('rolls up an owner spend by day, member, model, and feature', async () => {
      await orgEvent({ userId: 'user-a', feature: 'chat', costUsd: 0.01, creditsCharged: 50 });
      await orgEvent({ userId: 'user-a', feature: 'agent_execution', costUsd: 0.02, creditsCharged: 100 });
      await orgEvent({
        userId: 'user-b',
        feature: 'chat',
        provider: 'openai',
        model: 'gpt-4o',
        costUsd: 0.05,
        creditsCharged: 250,
      });

      const summary = await usageEventRepository.ownerUsageSummary('org-1', CreditHolderType.Organization);

      expect(summary.totals).toMatchObject({ requests: 3, creditsCharged: 400 });
      expect(summary.totals.cogsUsd).toBeCloseTo(0.08, 10);

      // Breakdowns are ordered biggest-spender first.
      expect(summary.byMember).toMatchObject([
        { userId: 'user-b', creditsCharged: 250, requests: 1 },
        { userId: 'user-a', creditsCharged: 150, requests: 2 },
      ]);
      expect(summary.byModel).toMatchObject([
        { provider: 'openai', model: 'gpt-4o', creditsCharged: 250 },
        { provider: 'bedrock', model: 'claude-sonnet-4-5', creditsCharged: 150 },
      ]);
      expect(summary.byFeature).toMatchObject([
        { feature: 'chat', creditsCharged: 300 },
        { feature: 'agent_execution', creditsCharged: 100 },
      ]);

      expect(summary.overTime).toHaveLength(1);
      expect(summary.overTime[0]).toMatchObject({ requests: 3, creditsCharged: 400 });
      expect(summary.overTime[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('scopes strictly to the given owner id and type', async () => {
      await orgEvent({ userId: 'user-a', creditsCharged: 100 });
      // Same id, different type: an agent that happens to share the org id.
      await record({ ownerId: 'org-1', ownerType: CreditHolderType.Agent, creditsCharged: 999 });
      // Different owner entirely.
      await record({ ownerId: 'org-2', ownerType: CreditHolderType.Organization, creditsCharged: 999 });

      const summary = await usageEventRepository.ownerUsageSummary('org-1', CreditHolderType.Organization);

      expect(summary.totals).toMatchObject({ requests: 1, creditsCharged: 100 });
    });

    it('excludes events outside the trailing window', async () => {
      await orgEvent({ creditsCharged: 100 });
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date('2020-01-01') } });
      const summary = await usageEventRepository.ownerUsageSummary('org-1', CreditHolderType.Organization, 30);
      expect(summary.overTime).toHaveLength(0);
      expect(summary.byMember).toHaveLength(0);
      expect(summary.totals).toEqual({ requests: 0, cogsUsd: 0, creditsCharged: 0 });
    });

    it('returns zeroed totals for an owner with no events', async () => {
      const summary = await usageEventRepository.ownerUsageSummary('org-empty', CreditHolderType.Organization);
      expect(summary).toEqual({
        overTime: [],
        byMember: [],
        byProject: [],
        byModel: [],
        byFeature: [],
        totals: { requests: 0, cogsUsd: 0, creditsCharged: 0 },
      });
    });
  });

  describe('lakeUsageSummary', () => {
    const lakeEvent = (overrides: Partial<IUsageEventInput> = {}) =>
      record({ feature: 'embedding', dataLakeId: 'lake-1', ...overrides });

    it('rolls up a lake spend by day, model, and feature', async () => {
      await lakeEvent({ userId: 'user-a', costUsd: 0.01, creditsCharged: 0 });
      await lakeEvent({ userId: 'user-a', provider: 'openai', model: 'gpt-4o', costUsd: 0.02, creditsCharged: 0 });
      await lakeEvent({ userId: 'user-b', costUsd: 0.05, creditsCharged: 0 });

      const summary = await usageEventRepository.lakeUsageSummary('lake-1');

      expect(summary.totals.requests).toBe(3);
      expect(summary.totals.cogsUsd).toBeCloseTo(0.08, 10);

      // Breakdowns are ordered biggest-cost first.
      // Sorted by cogsUsd desc: bedrock carries both user-a's first event (0.01) and
      // user-b's (0.05) = 0.06 total, ahead of openai's single 0.02 event.
      expect(summary.byModel).toMatchObject([
        { provider: 'bedrock', model: 'claude-sonnet-4-5', requests: 2 },
        { provider: 'openai', model: 'gpt-4o', requests: 1 },
      ]);
      expect(summary.byFeature).toMatchObject([{ feature: 'embedding', requests: 3 }]);

      expect(summary.overTime).toHaveLength(1);
      expect(summary.overTime[0]).toMatchObject({ requests: 3 });
    });

    it('scopes strictly to the given lake, never spilling to another lake or non-lake events', async () => {
      await lakeEvent({ costUsd: 0.01 });
      await lakeEvent({ dataLakeId: 'lake-2', costUsd: 0.99 });
      await record({ feature: 'chat', costUsd: 0.99 }); // no dataLakeId at all

      const summary = await usageEventRepository.lakeUsageSummary('lake-1');

      expect(summary.totals.requests).toBe(1);
      expect(summary.totals.cogsUsd).toBeCloseTo(0.01, 10);
    });

    it('excludes events outside the trailing window', async () => {
      await lakeEvent();
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date('2020-01-01') } });
      const summary = await usageEventRepository.lakeUsageSummary('lake-1', 30);
      expect(summary.overTime).toHaveLength(0);
      expect(summary.totals).toEqual({ requests: 0, cogsUsd: 0, creditsCharged: 0 });
    });

    it('returns zeroed totals for a lake with no ledgered spend', async () => {
      const summary = await usageEventRepository.lakeUsageSummary('lake-empty');
      expect(summary).toEqual({
        overTime: [],
        byModel: [],
        byFeature: [],
        totals: { requests: 0, cogsUsd: 0, creditsCharged: 0 },
      });
    });
  });

  describe('platformUsageSummary', () => {
    it('splits byModel by executed model, coalescing rows without one', async () => {
      await record();
      await record({ executedProvider: 'openai', executedModel: 'gpt-4o-mini' });
      const { byModel } = await usageEventRepository.platformUsageSummary();
      expect(byModel).toHaveLength(2);
      expect(byModel.map(r => [r.executedProvider, r.executedModel]).sort()).toEqual([
        ['bedrock', 'claude-sonnet-4-5'],
        ['openai', 'gpt-4o-mini'],
      ]);
    });

    it('rolls up across owners by day, feature, consumer, and model', async () => {
      await record({
        ownerId: 'u1',
        ownerType: CreditHolderType.User,
        feature: 'chat',
        source: 'web',
        costUsd: 0.01,
        creditsCharged: 50,
      });
      await record({
        ownerId: 'o1',
        ownerType: CreditHolderType.Organization,
        feature: 'completion_api',
        source: 'api',
        apiKeyId: 'k1',
        inputTokens: 100,
        outputTokens: 40,
        costUsd: 0.02,
        creditsCharged: 100,
      });
      await record({
        ownerId: 'o1',
        ownerType: CreditHolderType.Organization,
        feature: 'completion_api',
        source: 'api',
        apiKeyId: 'k1',
        inputTokens: 200,
        outputTokens: 60,
        costUsd: 0.03,
        creditsCharged: 150,
      });
      await record({
        ownerId: 'u2',
        ownerType: CreditHolderType.User,
        feature: 'completion_api',
        source: 'api',
        apiKeyId: 'k2',
        costUsd: 0.005,
        creditsCharged: 25,
      });

      const summary = await usageEventRepository.platformUsageSummary();

      expect(summary.totals).toMatchObject({ requests: 4, creditsCharged: 325 });
      expect(summary.totals.cogsUsd).toBeCloseTo(0.065, 10);

      // byConsumer covers only key-authed events, biggest spender first, with tokens.
      expect(summary.byConsumer).toMatchObject([
        { apiKeyId: 'k1', requests: 2, creditsCharged: 250, inputTokens: 300, outputTokens: 100 },
        { apiKeyId: 'k2', requests: 1, creditsCharged: 25 },
      ]);
      expect(summary.byFeature).toMatchObject([
        { feature: 'completion_api', creditsCharged: 275 },
        { feature: 'chat', creditsCharged: 50 },
      ]);
      expect(summary.overTime).toHaveLength(1);
      expect(summary.overTime[0]).toMatchObject({ requests: 4, creditsCharged: 325 });
    });

    it('applies the source filter as an extra $match (default: all sources)', async () => {
      await record({ source: 'web', creditsCharged: 50 });
      await record({ source: 'api', apiKeyId: 'k1', creditsCharged: 100 });

      const all = await usageEventRepository.platformUsageSummary();
      expect(all.totals.requests).toBe(2);

      const apiOnly = await usageEventRepository.platformUsageSummary({ source: 'api' });
      expect(apiOnly.totals).toMatchObject({ requests: 1, creditsCharged: 100 });
      expect(apiOnly.byConsumer).toMatchObject([{ apiKeyId: 'k1' }]);
    });

    it('applies the ownerType filter the same way as source', async () => {
      await record({ ownerId: 'u1', ownerType: CreditHolderType.User, creditsCharged: 10 });
      await record({ ownerId: 'o1', ownerType: CreditHolderType.Organization, creditsCharged: 20 });

      const users = await usageEventRepository.platformUsageSummary({ ownerType: CreditHolderType.User });
      expect(users.totals).toMatchObject({ requests: 1, creditsCharged: 10 });

      const orgs = await usageEventRepository.platformUsageSummary({ ownerType: CreditHolderType.Organization });
      expect(orgs.totals).toMatchObject({ requests: 1, creditsCharged: 20 });
    });

    it('excludes events without an apiKeyId from byConsumer', async () => {
      await record({ source: 'web', creditsCharged: 50 });
      await record({ source: 'api', apiKeyId: 'k1', creditsCharged: 100 });

      const summary = await usageEventRepository.platformUsageSummary();
      expect(summary.byConsumer).toHaveLength(1);
      expect(summary.byConsumer).toMatchObject([{ apiKeyId: 'k1' }]);
    });

    it('excludes events outside the trailing window', async () => {
      await record({ source: 'api', apiKeyId: 'k1', creditsCharged: 100 });
      await UsageEvent.collection.updateMany({}, { $set: { createdAt: new Date('2020-01-01') } });

      const summary = await usageEventRepository.platformUsageSummary({ days: 30 });
      expect(summary.totals).toEqual({ requests: 0, cogsUsd: 0, creditsCharged: 0 });
      expect(summary.byConsumer).toHaveLength(0);
    });

    it('returns zeroed totals when there are no events', async () => {
      const summary = await usageEventRepository.platformUsageSummary();
      expect(summary).toEqual({
        overTime: [],
        byFeature: [],
        byConsumer: [],
        byModel: [],
        totals: { requests: 0, cogsUsd: 0, creditsCharged: 0 },
      });
    });
  });

  describe('sessionUsageSummary', () => {
    it('splits by executed model only when includeExecuted', async () => {
      await record({ sessionId: 's-x' });
      await record({ sessionId: 's-x', executedProvider: 'openai', executedModel: 'gpt-4o-mini' });
      const withExec = await usageEventRepository.sessionUsageSummary('s-x', undefined, { includeExecuted: true });
      expect(withExec.byModel).toHaveLength(2);
      expect(withExec.byModel.map(r => r.executedModel).sort()).toEqual(['claude-sonnet-4-5', 'gpt-4o-mini']);
      const plain = await usageEventRepository.sessionUsageSummary('s-x');
      expect(plain.byModel).toHaveLength(1);
      expect(plain.byModel[0].requests).toBe(2);
      expect(plain.byModel[0]).not.toHaveProperty('executedModel');
    });

    it('rolls up a session by quest and by model with token totals', async () => {
      await record({
        sessionId: 's-1',
        requestId: 'quest-a',
        model: 'claude-sonnet-4-5',
        provider: 'bedrock',
        inputTokens: 1000,
        outputTokens: 400,
        cachedInputTokens: 100,
        costUsd: 0.01,
        creditsCharged: 50,
      });
      await record({
        sessionId: 's-1',
        requestId: 'quest-a',
        model: 'claude-sonnet-4-5',
        provider: 'bedrock',
        inputTokens: 500,
        outputTokens: 200,
        cachedInputTokens: 0,
        costUsd: 0.02,
        creditsCharged: 100,
      });
      await record({
        sessionId: 's-1',
        requestId: 'quest-b',
        model: 'gpt-4o',
        provider: 'openai',
        inputTokens: 2000,
        outputTokens: 800,
        cachedInputTokens: 0,
        costUsd: 0.05,
        creditsCharged: 250,
      });

      const summary = await usageEventRepository.sessionUsageSummary('s-1');

      expect(summary.totals).toMatchObject({
        requests: 3,
        creditsCharged: 400,
        inputTokens: 3500,
        outputTokens: 1400,
        cachedInputTokens: 100,
      });
      expect(summary.totals.cogsUsd).toBeCloseTo(0.08, 10);

      // Biggest spender first: quest-b (250) before quest-a (150).
      expect(summary.byQuest).toMatchObject([
        { requestId: 'quest-b', creditsCharged: 250, inputTokens: 2000 },
        { requestId: 'quest-a', creditsCharged: 150, inputTokens: 1500 },
      ]);
      expect(summary.byModel).toMatchObject([
        { provider: 'openai', model: 'gpt-4o', creditsCharged: 250 },
        { provider: 'bedrock', model: 'claude-sonnet-4-5', creditsCharged: 150 },
      ]);
    });

    it('scopes strictly to the session id', async () => {
      await record({ sessionId: 's-1', creditsCharged: 100 });
      await record({ sessionId: 's-2', creditsCharged: 999 });

      const summary = await usageEventRepository.sessionUsageSummary('s-1');
      expect(summary.totals).toMatchObject({ requests: 1, creditsCharged: 100 });
      expect(summary.byQuest).toHaveLength(1);
    });

    it('returns zeroed totals for a session with no events', async () => {
      const summary = await usageEventRepository.sessionUsageSummary('s-empty');
      expect(summary).toEqual({
        byQuest: [],
        byModel: [],
        totals: { requests: 0, cogsUsd: 0, creditsCharged: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      });
    });

    it('scopes to a single owner when one is given (mixed-owner session)', async () => {
      // Same session, spend billed to two different owners - the org owner must
      // only ever see their org's slice, never the other owner's.
      await record({
        sessionId: 's-mix',
        ownerId: 'org-1',
        ownerType: CreditHolderType.Organization,
        creditsCharged: 100,
      });
      await record({ sessionId: 's-mix', ownerId: 'user-x', ownerType: CreditHolderType.User, creditsCharged: 999 });

      const scoped = await usageEventRepository.sessionUsageSummary('s-mix', {
        ownerId: 'org-1',
        ownerType: CreditHolderType.Organization,
      });
      expect(scoped.totals).toMatchObject({ requests: 1, creditsCharged: 100 });

      // Unscoped (admin) still sees the whole session.
      const all = await usageEventRepository.sessionUsageSummary('s-mix');
      expect(all.totals).toMatchObject({ requests: 2, creditsCharged: 1099 });
    });
  });

  describe('sessionBelongsToOwner', () => {
    it('is true when the session has an event billed to the owner', async () => {
      await record({ sessionId: 's-1', ownerId: 'org-1', ownerType: CreditHolderType.Organization });

      const belongs = await usageEventRepository.sessionBelongsToOwner('s-1', 'org-1', CreditHolderType.Organization);
      expect(belongs).toBe(true);
    });

    it('is false for a different owner id', async () => {
      await record({ sessionId: 's-1', ownerId: 'org-1', ownerType: CreditHolderType.Organization });

      const belongs = await usageEventRepository.sessionBelongsToOwner('s-1', 'org-2', CreditHolderType.Organization);
      expect(belongs).toBe(false);
    });

    it('is false when the owner type differs (user pool vs org pool)', async () => {
      await record({ sessionId: 's-1', ownerId: 'org-1', ownerType: CreditHolderType.User });

      const belongs = await usageEventRepository.sessionBelongsToOwner('s-1', 'org-1', CreditHolderType.Organization);
      expect(belongs).toBe(false);
    });

    it('is false for a session with no events', async () => {
      const belongs = await usageEventRepository.sessionBelongsToOwner(
        's-none',
        'org-1',
        CreditHolderType.Organization
      );
      expect(belongs).toBe(false);
    });
  });

  describe('spendSummary', () => {
    it('splits byModel by executed model, coalescing rows without one', async () => {
      await record();
      await record({ executedProvider: 'openai', executedModel: 'gpt-4o-mini' });
      const { byModel } = await usageEventRepository.spendSummary();
      expect(byModel).toHaveLength(2);
      for (const r of byModel) expect([r.provider, r.model]).toEqual(['bedrock', 'claude-sonnet-4-5']);
      expect(byModel.map(r => [r.executedProvider, r.executedModel]).sort()).toEqual([
        ['bedrock', 'claude-sonnet-4-5'],
        ['openai', 'gpt-4o-mini'],
      ]);
    });

    it('model filter matches requested or executed model', async () => {
      await record({ model: 'opus' });
      await record({ model: 'sonnet', executedProvider: 'bedrock', executedModel: 'opus' });
      await record({ model: 'haiku' });
      const s = await usageEventRepository.spendSummary({ model: 'opus' });
      expect(s.totals.requests).toBe(2);
    });

    it('rolls up totals, models, accounts, and daily cost in one pass', async () => {
      await record({
        ownerId: 'org-1',
        ownerType: CreditHolderType.Organization,
        model: 'opus',
        costUsd: 2,
        creditsCharged: 200,
      });
      await record({
        ownerId: 'org-1',
        ownerType: CreditHolderType.Organization,
        model: 'opus',
        costUsd: 1,
        creditsCharged: 100,
      });
      await record({
        ownerId: 'user-9',
        ownerType: CreditHolderType.User,
        model: 'sonnet',
        costUsd: 1,
        creditsCharged: 100,
      });

      const summary = await usageEventRepository.spendSummary();

      expect(summary.totals).toEqual({ requests: 3, cogsUsd: 4, creditsCharged: 400 });
      expect(summary.activeAccounts).toBe(2);

      // Descending by cogsUsd: opus (3) before sonnet (1).
      expect(summary.byModel.map(m => m.model)).toEqual(['opus', 'sonnet']);
      expect(summary.byModel[0]).toMatchObject({ model: 'opus', requests: 2, cogsUsd: 3, creditsCharged: 300 });

      expect(summary.byAccount.map(a => a.ownerId)).toEqual(['org-1', 'user-9']);
      expect(summary.byAccount[0]).toMatchObject({
        ownerId: 'org-1',
        ownerType: CreditHolderType.Organization,
        requests: 2,
        cogsUsd: 3,
        creditsCharged: 300,
      });

      // Every event shares baseEvent's default createdAt day, so one daily bucket.
      expect(summary.dailyCost).toHaveLength(1);
      expect(summary.dailyCost[0].cogsUsd).toBe(4);
    });

    it('ranks both spend facets by cost, so a zero-credit cost driver leads', async () => {
      // Embeds with enforcement off, abort settlements and media all settle a real
      // costUsd with creditsCharged 0; a credit sort would bury this row last.
      await record({
        ownerId: 'org-embed',
        ownerType: CreditHolderType.Organization,
        model: 'titan-embed',
        costUsd: 9,
        creditsCharged: 0,
      });
      await record({
        ownerId: 'org-chat',
        ownerType: CreditHolderType.Organization,
        model: 'opus',
        costUsd: 1,
        creditsCharged: 5000,
      });

      const summary = await usageEventRepository.spendSummary();

      expect(summary.byModel.map(m => m.model)).toEqual(['titan-embed', 'opus']);
      expect(summary.byAccount.map(a => a.ownerId)).toEqual(['org-embed', 'org-chat']);
    });

    it('keeps the top cost driver when the account cap truncates the list', async () => {
      // 60 credit-heavy accounts whose cost is a rounding error, plus one zero-credit
      // account that dominates cost: ranked by credits it lands past the cap and
      // disappears from the one dashboard built to find it.
      await Promise.all([
        ...Array.from({ length: 60 }, (_, i) =>
          record({
            ownerId: `org-filler-${i}`,
            ownerType: CreditHolderType.Organization,
            costUsd: 0.01,
            creditsCharged: 1000,
          })
        ),
        record({ ownerId: 'org-embed', ownerType: CreditHolderType.Organization, costUsd: 50, creditsCharged: 0 }),
      ]);

      const summary = await usageEventRepository.spendSummary();

      // Asserted against the account count rather than SPEND_ACCOUNT_LIMIT so
      // retuning the cap doesn't break the test.
      expect(summary.activeAccounts).toBe(61);
      expect(summary.byAccount.length).toBeLessThan(61);
      expect(summary.byAccount[0]).toMatchObject({ ownerId: 'org-embed', cogsUsd: 50, creditsCharged: 0 });
    });

    it('computes p50/p95 latency and error/timeout/refusal/degenerate counts', async () => {
      // Latencies 100..500; p50 ~= 300, p95 ~= 500 under approximate percentile.
      for (const latencyMs of [100, 200, 300, 400, 500]) {
        await record({ latencyMs, status: 'ok' });
      }
      await record({ status: 'error', latencyMs: 600 });
      await record({ status: 'timeout', latencyMs: 700 });
      await record({ status: 'refusal', latencyMs: 800 });
      // A stream aborted as degenerate: billed like any other call, counted on its own so
      // the dashboard cannot read a repetition loop as a healthy success.
      await record({ status: 'degenerate', latencyMs: 900 });

      const summary = await usageEventRepository.spendSummary();

      expect(summary.status).toEqual({ total: 9, errors: 1, timeouts: 1, refusals: 1, degenerates: 1 });
      expect(summary.latency.p50).toBeGreaterThanOrEqual(200);
      expect(summary.latency.p50).toBeLessThanOrEqual(500);
      expect(summary.latency.p95).toBeGreaterThanOrEqual(summary.latency.p50);
    });

    it('counts failures and p95 latency per account', async () => {
      const org = { ownerId: 'org-1', ownerType: CreditHolderType.Organization };
      for (const latencyMs of [100, 200, 300]) {
        await record({ ...org, latencyMs, status: 'ok' });
      }
      await record({ ...org, status: 'error', latencyMs: 400 });
      await record({ ...org, status: 'timeout', latencyMs: 500 });
      // Refusals and degenerates are their own rates, not failures.
      await record({ ...org, status: 'refusal', latencyMs: 600 });
      await record({ ...org, status: 'degenerate', latencyMs: 700 });
      // No latencyMs anywhere: p95 reads 0 rather than null.
      await record({ ownerId: 'user-9', ownerType: CreditHolderType.User, status: 'ok' });

      const summary = await usageEventRepository.spendSummary();
      const byOwner = Object.fromEntries(summary.byAccount.map(a => [a.ownerId, a]));

      expect(byOwner['org-1']).toMatchObject({ requests: 7, failures: 2 });
      expect(byOwner['org-1'].p95LatencyMs).toBeGreaterThanOrEqual(500);
      expect(byOwner['org-1'].p95LatencyMs).toBeLessThanOrEqual(700);
      expect(byOwner['user-9']).toMatchObject({ requests: 1, failures: 0, p95LatencyMs: 0 });
    });

    it('honors the date window and the user/model filters', async () => {
      // timestamps:true governs createdAt through Mongoose, so age this row via the raw driver.
      const oldDoc = await record({ userId: 'u-a', model: 'opus' });
      await UsageEvent.collection.updateOne(
        { _id: oldDoc!._id },
        { $set: { createdAt: new Date('2020-01-01T00:00:00Z') } }
      );
      await record({ userId: 'u-a', model: 'opus' });
      await record({ userId: 'u-b', model: 'opus' });
      await record({ userId: 'u-a', model: 'sonnet' });

      const from = new Date('2024-01-01T00:00:00Z');
      const byUser = await usageEventRepository.spendSummary({ from, userId: 'u-a' });
      // Excludes the 2020 row (out of window) and the u-b row (other user).
      expect(byUser.totals.requests).toBe(2);

      const byModel = await usageEventRepository.spendSummary({ from, userId: 'u-a', model: 'opus' });
      expect(byModel.totals.requests).toBe(1);
    });

    it('treats the window as half-open [from, to): excludes an event at exactly `to`', async () => {
      const boundary = new Date('2024-06-01T00:00:00Z');
      const inside = await record();
      await UsageEvent.collection.updateOne(
        { _id: inside!._id },
        { $set: { createdAt: new Date('2024-05-31T23:59:59Z') } }
      );
      const onBoundary = await record();
      await UsageEvent.collection.updateOne({ _id: onBoundary!._id }, { $set: { createdAt: boundary } });

      // The prior window's upper bound abuts the current window's `from`; an event
      // on that instant must land in exactly one window, not both.
      const summary = await usageEventRepository.spendSummary({
        from: new Date('2024-05-01T00:00:00Z'),
        to: boundary,
      });
      expect(summary.totals.requests).toBe(1);
    });

    it('returns zeroed structure for an empty window', async () => {
      const summary = await usageEventRepository.spendSummary({ from: new Date('2099-01-01T00:00:00Z') });

      expect(summary.totals).toEqual({ requests: 0, cogsUsd: 0, creditsCharged: 0 });
      expect(summary.activeAccounts).toBe(0);
      expect(summary.latency).toEqual({ p50: 0, p95: 0 });
      expect(summary.status).toEqual({ total: 0, errors: 0, timeouts: 0, refusals: 0, degenerates: 0 });
      expect(summary.byModel).toEqual([]);
      expect(summary.byAccount).toEqual([]);
      expect(summary.dailyCost).toEqual([]);
    });
  });
});

describe('UsageEventRepository.creditsSpentByUser', () => {
  const from = new Date('2026-10-20T10:00:00Z');
  const to = new Date('2026-10-21T10:00:00Z');
  const at = async (createdAt: Date, overrides: Partial<IUsageEventInput> = {}) => {
    const event = await record(overrides);
    // Raw driver update: mongoose timestamps make createdAt immutable via the model.
    await UsageEvent.collection.updateOne({ _id: event!._id }, { $set: { createdAt } });
  };

  it('sums creditsCharged inside [from, to) for that user only, not adding the write-off it already includes', async () => {
    await at(from, { creditsCharged: 30 });
    await at(new Date('2026-10-21T09:59:59Z'), { creditsCharged: 20, writtenOffCredits: 5 });
    await at(to, { creditsCharged: 1000 });
    await at(new Date('2026-10-20T09:59:59Z'), { creditsCharged: 1000 });
    await at(new Date('2026-10-20T12:00:00Z'), { userId: 'someone-else', creditsCharged: 1000 });

    await expect(usageEventRepository.creditsSpentByUser('user-1', from, to)).resolves.toBe(50);
  });

  it('returns 0 when the user spent nothing in the window', async () => {
    await expect(usageEventRepository.creditsSpentByUser('user-1', from, to)).resolves.toBe(0);
  });
});

describe('UsageEventRepository.activitySummaryByUser', () => {
  const from = new Date('2026-10-20T10:00:00Z');
  const to = new Date('2026-10-21T10:00:00Z');
  const at = async (createdAt: Date, overrides: Partial<IUsageEventInput> = {}) => {
    const event = await record(overrides);
    // Raw driver update: mongoose timestamps make createdAt immutable via the model.
    await UsageEvent.collection.updateOne({ _id: event!._id }, { $set: { createdAt } });
  };

  it('counts events by outcome and sums credits inside [from, to) for that user only', async () => {
    const latest = new Date('2026-10-21T09:00:00Z');
    await at(from, { creditsCharged: 30 });
    await at(latest, { creditsCharged: 5, writtenOffCredits: 5, status: 'error' });
    await at(new Date('2026-10-20T12:00:00Z'), { creditsCharged: 0, status: 'refusal' });
    await at(to, { creditsCharged: 1000 });
    await at(new Date('2026-10-20T12:00:00Z'), { userId: 'someone-else', creditsCharged: 1000 });

    await expect(usageEventRepository.activitySummaryByUser('user-1', from, to, 100)).resolves.toEqual({
      events: 3,
      completed: 1,
      failed: 2,
      credits: 35,
      latestAt: latest,
    });
  });

  it('returns zeros and no latestAt when the user had no usage in the window', async () => {
    await expect(usageEventRepository.activitySummaryByUser('user-1', from, to, 100)).resolves.toEqual({
      events: 0,
      completed: 0,
      failed: 0,
      credits: 0,
      latestAt: null,
    });
  });

  it('summarises only the newest `limit` events, so a busy account is a bounded read', async () => {
    const latest = new Date('2026-10-21T09:00:00Z');
    await at(new Date('2026-10-20T11:00:00Z'), { creditsCharged: 1000 });
    await at(new Date('2026-10-20T12:00:00Z'), { creditsCharged: 7 });
    await at(latest, { creditsCharged: 3 });

    await expect(usageEventRepository.activitySummaryByUser('user-1', from, to, 2)).resolves.toEqual({
      events: 2,
      completed: 2,
      failed: 0,
      credits: 10,
      latestAt: latest,
    });
  });
});

describe('UsageEventRepository.creditsSpentByUsers', () => {
  it('sums creditsCharged per user without re-adding write-offs, leaving out users who spent nothing', async () => {
    await record({ userId: 'user-1', creditsCharged: 30 });
    await record({ userId: 'user-1', creditsCharged: 20, writtenOffCredits: 5 });
    await record({ userId: 'user-2', creditsCharged: 7 });
    await record({ userId: 'someone-else', creditsCharged: 1000 });

    await expect(usageEventRepository.creditsSpentByUsers(['user-1', 'user-2', 'user-3'])).resolves.toEqual({
      'user-1': 50,
      'user-2': 7,
    });
  });

  it('returns nothing for no users', async () => {
    await expect(usageEventRepository.creditsSpentByUsers([])).resolves.toEqual({});
  });
});

describe('UsageEventRepository API and non-API usage', () => {
  const at = async (createdAt: string, overrides: Partial<IUsageEventInput> = {}) => {
    const doc = await record(overrides);
    await UsageEvent.collection.updateOne({ _id: doc!._id }, { $set: { createdAt: new Date(createdAt) } });
  };

  it('buckets usage per minute, splitting API from other events and leaving out written-off credits', async () => {
    await at('2026-12-01T10:05:50Z', { apiKeyId: 'key-1', creditsCharged: 20, writtenOffCredits: 5 });
    await at('2026-12-01T10:05:10Z', { creditsCharged: 10 });
    await at('2026-12-01T10:03:00Z', { apiKeyId: 'key-1', creditsCharged: 1 });
    await at('2026-12-01T09:59:59Z', { creditsCharged: 100 });
    await at('2026-12-01T11:00:00Z', { creditsCharged: 100 });
    await at('2026-12-01T10:04:00Z', { userId: 'someone-else' });

    await expect(
      usageEventRepository.usageTimelineByUser(
        'user-1',
        new Date('2026-12-01T10:00:00Z'),
        new Date('2026-12-01T11:00:00Z')
      )
    ).resolves.toEqual([
      { at: new Date('2026-12-01T10:03:00Z'), credits: 1, apiEvents: 1, nonApiEvents: 0 },
      { at: new Date('2026-12-01T10:05:00Z'), credits: 25, apiEvents: 1, nonApiEvents: 1 },
    ]);
  });

  it('counts non-API events per user with the newest time, leaving out users with none', async () => {
    await at('2026-12-01T10:00:00Z');
    await at('2026-12-03T10:00:00Z');
    await at('2026-12-04T10:00:00Z', { apiKeyId: 'key-1' });
    await at('2026-12-04T10:00:00Z', { userId: 'user-2', apiKeyId: 'key-2' });

    await expect(usageEventRepository.nonApiUsageByUsers(['user-1', 'user-2'])).resolves.toEqual({
      'user-1': { events: 2, lastAt: new Date('2026-12-03T10:00:00Z') },
    });
    await expect(usageEventRepository.nonApiUsageByUsers([])).resolves.toEqual({});
  });
});

describe('UsageEventRepository.largestSettlementOverHold', () => {
  const since = new Date(Date.now() - 60 * 60 * 1000);

  it('ratios creditsCharged over the hold, not adding the write-off it already includes', async () => {
    await record({ userId: 'user-1', reservedCredits: 10, creditsCharged: 40, writtenOffCredits: 30 });
    await record({ userId: 'user-1', reservedCredits: 10, creditsCharged: 20 });
    await record({ userId: 'user-1', creditsCharged: 1000 });
    await record({ userId: 'someone-else', reservedCredits: 1, creditsCharged: 1000 });

    await expect(usageEventRepository.largestSettlementOverHold(['user-1', 'user-2'], since)).resolves.toEqual({
      'user-1': { reservedCredits: 10, settledCredits: 40, ratio: 4 },
    });
  });

  it('returns nothing for no users', async () => {
    await expect(usageEventRepository.largestSettlementOverHold([], since)).resolves.toEqual({});
  });
});

describe('UsageEventRepository funding stamp', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  afterEach(async () => {
    await CreditLot.deleteMany({});
    await User.deleteMany({});
  });

  const createLot = (ownerId: string, source: 'promo' | 'pack', amount: number, expiresInDays: number) =>
    CreditLot.create({
      ownerId,
      ownerType: CreditHolderType.User,
      source,
      amount,
      expiresAt: new Date(Date.now() + expiresInDays * DAY_MS),
    });

  it('splits the charge across the lots it drew from, soonest expiry first', async () => {
    // 100 promo + 500 pack granted, 480 left after this charge: 120 consumed, the last 50 of it this charge.
    const user = await User.create({
      username: `u-${new mongoose.Types.ObjectId()}`,
      name: 'Funding fixture',
      currentCredits: 480,
    });
    await createLot(user.id, 'pack', 500, 365);
    await createLot(user.id, 'promo', 100, 90);

    const doc = await record({ userId: user.id, ownerId: user.id, creditsCharged: 50 });

    expect(doc!.fundingBreakdown).toEqual({ granted: 30, purchased: 20, subscription: 0, unknown: 0 });
  });

  it("reads an organization holder's own balance", async () => {
    const org = await Organization.create({
      name: 'Funding org',
      userId: 'owner',
      users: [],
      groups: [],
      currentCredits: 480,
    });
    const lot = (source: 'promo' | 'pack', amount: number, expiresInDays: number) =>
      CreditLot.create({
        ownerId: org.id,
        ownerType: CreditHolderType.Organization,
        source,
        amount,
        expiresAt: new Date(Date.now() + expiresInDays * DAY_MS),
      });
    await lot('pack', 500, 365);
    await lot('promo', 100, 90);

    const doc = await record({ ownerId: org.id, ownerType: CreditHolderType.Organization, creditsCharged: 50 });

    expect(doc!.fundingBreakdown).toEqual({ granted: 30, purchased: 20, subscription: 0, unknown: 0 });
    await Organization.deleteMany({});
  });

  it('leaves the row unstamped when the holder record is gone', async () => {
    const goneUserId = new mongoose.Types.ObjectId().toString();
    await createLot(goneUserId, 'pack', 500, 365);

    const doc = await record({ userId: goneUserId, ownerId: goneUserId, creditsCharged: 50 });

    expect(doc).not.toBeNull();
    expect(doc!.fundingBreakdown).toBeUndefined();
  });

  it('marks the charge unknown when the holder has no lots', async () => {
    const doc = await record({ creditsCharged: 50 });

    expect(doc!.fundingBreakdown).toEqual({ granted: 0, purchased: 0, subscription: 0, unknown: 50 });
  });

  it('leaves zero-credit rows unstamped', async () => {
    const doc = await record({ creditsCharged: 0, status: 'refusal' });

    expect(doc!.fundingBreakdown).toBeUndefined();
  });

  it('keeps a breakdown the caller already supplied', async () => {
    const supplied = { granted: 0, purchased: 50, subscription: 0, unknown: 0 };

    const doc = await record({ fundingBreakdown: supplied });

    expect(doc!.fundingBreakdown).toEqual(supplied);
  });

  it('records the event unstamped when the funding lookup fails', async () => {
    const failing = new UsageEventRepository(UsageEvent, async () => {
      throw new Error('lots unavailable');
    });

    const doc = await failing.record(baseEvent);

    expect(doc).not.toBeNull();
    expect(doc!.fundingBreakdown).toBeUndefined();
  });
});

describe('UsageEventRepository.costByFundingCohort', () => {
  afterEach(async () => {
    await User.deleteMany({});
  });

  const createUser = (createdAt: Date) =>
    User.create({ username: `u-${new mongoose.Types.ObjectId()}`, name: 'Cohort fixture', createdAt });

  it('splits provider cost by funding share and groups spenders by signup week', async () => {
    // Wednesday and Friday of the same UTC week, and a user from the week before.
    const early = await createUser(new Date('2026-10-21T10:00:00Z'));
    const late = await createUser(new Date('2026-10-23T22:00:00Z'));
    const older = await createUser(new Date('2026-10-14T10:00:00Z'));
    const recordFor = (userId: string, overrides: Partial<IUsageEventInput>) =>
      record({ userId, ownerId: userId, ...overrides });

    await recordFor(early.id, {
      costUsd: 1,
      creditsCharged: 100,
      fundingBreakdown: { granted: 75, purchased: 25, subscription: 0, unknown: 0 },
    });
    await recordFor(late.id, {
      costUsd: 2,
      creditsCharged: 40,
      fundingBreakdown: { granted: 40, purchased: 0, subscription: 0, unknown: 0 },
    });
    await recordFor(late.id, { costUsd: 0.5, creditsCharged: 0, status: 'refusal' });
    await recordFor(older.id, {
      costUsd: 4,
      creditsCharged: 10,
      fundingBreakdown: { granted: 0, purchased: 0, subscription: 10, unknown: 0 },
    });

    const rows = await usageEventRepository.costByFundingCohort(30);

    expect(rows).toEqual([
      {
        cohortWeek: new Date('2026-10-19T00:00:00Z'),
        accounts: 2,
        costUsd: { granted: 2.75, purchased: 0.25, subscription: 0, unknown: 0 },
        credits: { granted: 115, purchased: 25, subscription: 0, unknown: 0 },
        unattributedCostUsd: 0.5,
        platformCostUsd: 0,
      },
      {
        cohortWeek: new Date('2026-10-12T00:00:00Z'),
        accounts: 1,
        costUsd: { granted: 0, purchased: 0, subscription: 4, unknown: 0 },
        credits: { granted: 0, purchased: 0, subscription: 10, unknown: 0 },
        unattributedCostUsd: 0,
        platformCostUsd: 0,
      },
    ]);
  });

  it('puts spenders without a user record in a null cohort', async () => {
    await record({ userId: 'gone-user', costUsd: 1, creditsCharged: 0 });

    const rows = await usageEventRepository.costByFundingCohort(30);

    expect(rows).toEqual([expect.objectContaining({ cohortWeek: null, accounts: 1, unattributedCostUsd: 1 })]);
  });
});
