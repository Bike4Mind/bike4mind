import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { ApiKeyType } from '@bike4mind/common';
import { createMongoServer } from '../../__test__/createMongoServer';
// Imported directly, never through the package root, so the model file alone must register the plugin.
import { ApiKey, apiKeyRepository } from './ApiKeyModel';

let server: MongoMemoryServer;

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri(), { autoIndex: false });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

describe('ApiKey loaded by a direct model-file import', () => {
  it('returns the id virtual from lean({ virtuals: true }) reads', async () => {
    const created = await ApiKey.create({
      userId: 'lean-virtuals-user',
      apiKey: 'sk-plain',
      type: ApiKeyType.anthropic,
      isActive: true,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const expectedId = String(created._id);

    const byType = await apiKeyRepository.findByUserIdAndType('lean-virtuals-user', ApiKeyType.anthropic);
    expect(byType?.id).toBe(expectedId);

    const byTypes = await apiKeyRepository.findByUserIdAndTypes('lean-virtuals-user', [ApiKeyType.anthropic]);
    expect(byTypes.map(doc => doc.id)).toEqual([expectedId]);
  });
});
