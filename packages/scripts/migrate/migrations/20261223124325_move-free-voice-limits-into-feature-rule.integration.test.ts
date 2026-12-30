import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { FreeTierFeatureAccessSchema } from '@bike4mind/common';
import { resolveVoiceFreeLimits } from '@bike4mind/server-utils/voice/voiceFreeLimits';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../database/src/__test__/createMongoServer';

// Only the native collection is used, so point it at the test connection instead of loading the model barrel.
vi.mock('@bike4mind/database', async () => {
  const { default: m } = await import('mongoose');
  return {
    AdminSettings: {
      get collection() {
        return m.connection.collection('adminsettings');
      },
    },
  };
});

const { default: migration } = await import('./20261223124325_move-free-voice-limits-into-feature-rule');

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;

const RULES = 'freeTierFeatureAccess';
const settings = () => mongoose.connection.collection('adminsettings');
const store = async (values: Record<string, unknown>) => {
  const rows = Object.entries(values).map(([settingName, settingValue]) => ({ settingName, settingValue }));
  if (rows.length) await settings().insertMany(rows);
};
const stored = async (): Promise<Record<string, string>> =>
  Object.fromEntries((await settings().find().toArray()).map(row => [row.settingName, row.settingValue]));
const old = (minutes?: unknown, platform?: unknown, reserved?: unknown) =>
  Object.fromEntries(
    Object.entries({
      freeTierDailyVoiceMinutes: minutes,
      voicePlatformMaxConcurrentCalls: platform,
      voicePaidReservedCalls: reserved,
    }).filter(([, value]) => value !== undefined)
  );

/** The limits a call is held to. Without a platform cap the free share is ignored. */
const effective = (values: Record<string, string>) => {
  const { dailyMinutes, calls } = resolveVoiceFreeLimits(values);
  const { maxConcurrentCalls: platform, freeMaxConcurrentCalls: free } = calls;
  return { dailyMinutes, platform, free: platform > 0 ? Math.min(platform, free) : 'uncapped' };
};

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri('move-free-voice-limits'), { autoIndex: false, autoCreate: false });
  await settings().createIndex({ settingName: 1 }, { unique: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  await settings().deleteMany({});
});

it.each<[string, Record<string, unknown>, unknown]>([
  ['nothing stored', {}, undefined],
  ['only the platform cap', old(undefined, 20), undefined],
  ['blank and invalid values', old('', 20, 'many'), undefined],
  ['all three', old(25, 20, 5), { dailyLimit: 25 }],
  ['numbers stored as text', old('25', '20', '5'), { dailyLimit: 25 }],
  ['zeros', old(0, 10, 0), { dailyLimit: 0 }],
  ['only a paid reserve', old(undefined, undefined, 3), undefined],
  ['a reserve over the cap', old(undefined, 2, 5), undefined],
  ['no platform cap', old(15, 0, 2), { dailyLimit: 15 }],
  ['an empty rules object', { ...old(25), [RULES]: {} }, { dailyLimit: 25 }],
  [
    'a rule that sets the minutes',
    { ...old(25, 20, 5), [RULES]: { voiceConversation: { allowApiKey: false, dailyLimit: 0 } } },
    { allowApiKey: false, dailyLimit: 0 },
  ],
  [
    'a rule that sets the free calls',
    { ...old(25, 20, 5), [RULES]: { voiceConversation: { maxConcurrent: 4 } } },
    { maxConcurrent: 4, dailyLimit: 25 },
  ],
  [
    'rules stored as text',
    { ...old(25), [RULES]: '{"voiceConversation":{"models":["elevenlabs"]}}' },
    { models: ['elevenlabs'], dailyLimit: 25 },
  ],
])('keeps the effective limits, and a rerun changes nothing: %s', async (_name, values, voiceRule) => {
  await store(values);
  const before = await stored();
  await migration.up();
  const after = await stored();

  expect(effective(after)).toEqual(effective(before));
  expect(after).toEqual({ ...before, ...(voiceRule ? { [RULES]: { voiceConversation: voiceRule } } : {}) });
  if (voiceRule) expect(FreeTierFeatureAccessSchema.safeParse(after[RULES]).success).toBe(true);
  await migration.up();
  expect(await stored()).toEqual(after);
});

it('keeps the paid reserve when the platform cap changes later', async () => {
  await store(old(25, 20, 5));
  await migration.up();
  await settings().updateOne({ settingName: 'voicePlatformMaxConcurrentCalls' }, { $set: { settingValue: 8 } });
  expect(effective(await stored())).toEqual({ dailyMinutes: 25, platform: 8, free: 3 });
});

it('leaves the other features alone', async () => {
  await store({ ...old(25), [RULES]: { chat: { dailyLimit: 5 } } });
  await migration.up();
  expect((await stored())[RULES]).toEqual({ chat: { dailyLimit: 5 }, voiceConversation: { dailyLimit: 25 } });
});

it.each(['not json', { voiceConversation: 'paid' }, { voiceConversation: null }, ['chat']])(
  'leaves unreadable rules as they are: %j',
  async value => {
    await store({ ...old(25, 20, 5), [RULES]: value });
    await migration.up();
    expect((await stored())[RULES]).toEqual(value);
  }
);

it.each<[string, Record<string, unknown>]>([
  ['changes the rules', { [RULES]: { chat: { dailyLimit: 5 } } }],
  ['creates them', {}],
])('keeps an admin save that %s while it runs', async (_name, rules) => {
  await store({ ...old(25), ...rules });
  const collection = settings();
  const findOne = collection.findOne.bind(collection);
  vi.spyOn(mongoose.connection, 'collection').mockReturnValue(collection);
  let raced = false;
  const spy = vi.spyOn(collection, 'findOne').mockImplementation((async (filter: Record<string, unknown>) => {
    const row = await findOne(filter);
    if (filter.settingName === RULES && !raced) {
      raced = true;
      await collection.updateOne(filter, { $set: { settingValue: { chat: { dailyLimit: 9 } } } }, { upsert: true });
    }
    return row;
  }) as never);
  await migration.up();
  spy.mockRestore();
  vi.mocked(mongoose.connection.collection).mockRestore();
  expect(raced).toBe(true);
  expect((await stored())[RULES]).toEqual({ chat: { dailyLimit: 9 }, voiceConversation: { dailyLimit: 25 } });
});
