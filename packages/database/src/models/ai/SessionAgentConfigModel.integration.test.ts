import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../__test__/createMongoServer';
import { sessionAgentConfigRepository as repo } from './SessionAgentConfigModel';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoServer>>;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const config = (agentId: string) => ({
  sessionId: 'session-1',
  agentId,
  userId: 'owner',
  proactiveMessaging: { enabled: false, activeHours: { startHour: 9, endHour: 17 }, systemPrompt: 'keep' },
});

beforeEach(async () => {
  await mongoose.connection.collection('sessionagentconfigs').deleteMany({});
  await repo.create(config('agent-a') as never);
  await repo.create(config('agent-b') as never);
});

const edit = {
  userId: 'sharee',
  proactiveMessaging: { enabled: true, activeHours: { startHour: 8, endHour: 18 }, systemPrompt: 'new' },
};

describe('sessionAgentConfigRepository.updateBySessionAndAgent', () => {
  it('re-stamps and rewrites only the matching pair', async () => {
    const updated = await repo.updateBySessionAndAgent('session-1', 'agent-a', edit);

    expect(updated).toMatchObject({ userId: 'sharee', proactiveMessaging: { enabled: true, systemPrompt: 'new' } });
    expect(await repo.findBySessionAndAgent('session-1', 'agent-b')).toMatchObject({
      userId: 'owner',
      proactiveMessaging: { enabled: false, systemPrompt: 'keep' },
    });
  });

  it('returns null and writes nothing when the pair does not exist', async () => {
    expect(await repo.updateBySessionAndAgent('session-2', 'agent-a', edit)).toBeNull();
    expect(await repo.findBySessionAndAgent('session-1', 'agent-a')).toMatchObject({ userId: 'owner' });
  });
});

describe('saved API key scope', () => {
  const read = async () => (await repo.findBySessionAndAgent('session-1', 'agent-a'))!;

  it('is absent on a config saved without it', async () => {
    expect(await read()).not.toHaveProperty('savedViaApiKey');
    expect(await read()).not.toHaveProperty('adminRoleWithheld');
  });

  it('is stored on create and follows the last save, by id as the queue worker reads it', async () => {
    const created = await repo.create({ ...config('agent-c'), savedViaApiKey: true, adminRoleWithheld: true });
    expect(await repo.findById(created.id)).toMatchObject({ savedViaApiKey: true, adminRoleWithheld: true });

    const { id } = await read();
    for (const auth of [
      { savedViaApiKey: true, adminRoleWithheld: true },
      { savedViaApiKey: true, adminRoleWithheld: false },
      { savedViaApiKey: false, adminRoleWithheld: false },
    ]) {
      await repo.update({ id, userId: 'owner', ...auth, 'proactiveMessaging.enabled': true });
      expect(await repo.findById(id)).toMatchObject({ ...auth, proactiveMessaging: { systemPrompt: 'keep' } });
    }
  });

  it('survives the timestamp a sent message writes', async () => {
    const { id } = await read();
    await repo.update({ id, savedViaApiKey: true, adminRoleWithheld: true });
    await repo.updateLastProactiveMessageAt('session-1', 'agent-a', new Date());
    expect(await repo.findById(id)).toMatchObject({ savedViaApiKey: true, adminRoleWithheld: true });
  });
});

describe('sessionAgentConfigRepository.pauseForDepartedOwner', () => {
  const enabled = async (agentId: string) =>
    (await repo.findBySessionAndAgent('session-1', agentId))?.proactiveMessaging.enabled;

  beforeEach(async () => {
    await mongoose.connection.collection('sessionagentconfigs').deleteMany({});
    const on = { proactiveMessaging: { ...config('').proactiveMessaging, enabled: true } };
    await repo.create({ ...config('payer'), ...on, payerOrganizationId: 'org-1' } as never);
    await repo.create({
      ...config('works-in'),
      ...on,
      payerOrganizationId: null,
      workingOrganizationId: 'org-1',
    } as never);
    await repo.create({ ...config('personal'), ...on, payerOrganizationId: null } as never);
    await repo.create({ ...config('unstored'), ...on } as never);
    await repo.create({ ...config('other-user'), ...on, userId: 'someone', payerOrganizationId: 'org-1' } as never);
  });

  it('pauses what the member set up with the organization, and nothing else', async () => {
    expect(await repo.pauseForDepartedOwner('owner', 'org-1', { includeUnstored: false })).toBe(2);
    expect(await Promise.all(['payer', 'works-in', 'personal', 'unstored', 'other-user'].map(enabled))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  it('includes schedules without stored accounts when the organization was the saved payer, but not personal ones', async () => {
    expect(await repo.pauseForDepartedOwner('owner', 'org-1', { includeUnstored: true })).toBe(3);
    expect(await enabled('unstored')).toBe(false);
    expect(await enabled('personal')).toBe(true);
  });
});
