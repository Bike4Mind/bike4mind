import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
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

const { default: migration } = await import('./20261210093209_swap-intent-classifier-nano-fallback');

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
let server: Awaited<ReturnType<typeof createMongoServer>>;

const settings = () => mongoose.connection.collection('adminsettings');
const row = (settingValue: unknown) => settings().insertOne({ settingName: 'orchestrationDefaults', settingValue });
const fallbacks = async () =>
  (
    (await settings().findOne({ settingName: 'orchestrationDefaults' }))?.settingValue as {
      intentClassifier?: { fallbackModels?: string[] };
    }
  )?.intentClassifier?.fallbackModels;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri('swap-intent-classifier-nano-fallback'), {
    autoIndex: false,
    autoCreate: false,
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  await settings().deleteMany({});
});

it.each([
  [
    ['a', 'gpt-5.4-nano'],
    ['a', 'gpt-6-luna'],
  ],
  [['gpt-5.4-nano', 'gpt-6-luna'], ['gpt-6-luna']],
  [['gpt-5.4-nano', 'gpt-5.4-nano'], ['gpt-6-luna']],
  [
    ['a', 'b'],
    ['a', 'b'],
  ],
])('turns %j into %j, and a rerun changes nothing', async (before, after) => {
  await row({ intentClassifier: { fallbackModels: before }, other: 1 });
  await migration.up();
  expect(await fallbacks()).toEqual(after);
  await migration.up();
  expect(await fallbacks()).toEqual(after);
});

it('leaves a row with no intent classifier alone', async () => {
  await row({ other: 1 });
  await migration.up();
  expect((await settings().findOne({}))?.settingValue).toEqual({ other: 1 });
});

it('warns when the setting is stored as a JSON string it cannot reach', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await row(JSON.stringify({ intentClassifier: { fallbackModels: ['gpt-5.4-nano'] } }));
  await migration.up();
  expect(warn).toHaveBeenCalledOnce();
});
