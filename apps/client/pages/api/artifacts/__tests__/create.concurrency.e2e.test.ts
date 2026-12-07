// @vitest-environment node
/**
 * Two clients of one notebook saving the same AI reply at once, through the real POST /api/artifacts
 * handler (its full baseApi chain) and artifact repositories against real Mongo. Only API-key validation and rate limiting are
 * stubbed. The unique indexes must leave exactly one artifact, content and version row, and the loser
 * must get a "saved" answer, not a 500. Run `pnpm --filter @bike4mind/services-core build` first.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import mongoose from 'mongoose';
import { createMocks } from 'node-mocks-http';
import type { MongoMemoryServer } from 'mongodb-memory-server';
// createMongoServer is not exported from the package barrel / dist; deep-import the source.
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../packages/database/src/__test__/createMongoServer';

const { mockValidate } = vi.hoisted(() => ({ mockValidate: vi.fn() }));

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  checkApiKeyRateLimit: vi.fn().mockResolvedValue({ allowed: true, retryAfter: undefined, headers: {} }),
}));
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: vi.fn().mockResolvedValue(undefined),
  logEventSafe: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  validateUserApiKey: (...a: unknown[]) => mockValidate(...a),
}));
vi.mock('@bike4mind/database/connect', () => ({ connectDB: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@server/auth/auth', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  auth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { ApiKeyScope } from '@bike4mind/common';
import {
  AdminSettings,
  Artifact,
  ArtifactContent,
  ArtifactVersion,
  User,
  artifactRepository,
} from '@bike4mind/database';
import handler from '../index';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
beforeEach(async () => {
  // dropDatabase also drops the unique indexes this test relies on.
  await Promise.all([Artifact.createIndexes(), ArtifactContent.createIndexes(), ArtifactVersion.createIndexes()]);
  await AdminSettings.create({ settingName: 'apiKeyAccess', settingValue: 'all' });
  const user = await User.create({
    username: 'saver',
    name: 'Saver',
    email: 'saver@example.com',
    aupAcceptedVersion: '2026-01-01',
  });
  mockValidate.mockResolvedValue({
    isValid: true,
    keyId: 'k1',
    userId: user.id,
    scopes: [ApiKeyScope.WRITE_NOTEBOOKS],
    rateLimit: { requestsPerMinute: 600, requestsPerDay: 100000 },
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await mongoose.connection.dropDatabase();
});

async function postCreate(body: object) {
  const { req, res } = createMocks(
    {
      method: 'POST',
      url: '/api/artifacts',
      body,
      headers: { 'x-api-key': 'sk-test-valid-key', 'content-type': 'application/json' },
    } as never,
    { eventEmitter: EventEmitter }
  );
  // any: the handler's Express-typed params vs node-mocks-http mocks.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (handler as any)(req, res);
  return res;
}

describe('POST /api/artifacts concurrent creates with one id', () => {
  it('stores one artifact and answers every client as saved', async () => {
    const id = 'artifact_html_landing-page_1733300000123_0';
    const body = { id, type: 'html', title: 'Landing page', content: '<html></html>', identifier: 'landing-page' };

    const mainWriteReached = Promise.withResolvers<void>();
    const releaseMainWrite = Promise.withResolvers<void>();
    const createArtifact = artifactRepository.create.bind(artifactRepository);
    vi.spyOn(artifactRepository, 'create').mockImplementationOnce(async input => {
      mainWriteReached.resolve();
      await releaseMainWrite.promise;
      return createArtifact(input);
    });
    const winner = postCreate(body);
    try {
      // Content and version exist, but the artifact row is still pending: the loser must see 409.
      await Promise.race([
        mainWriteReached.promise,
        winner.then(() => {
          throw new Error('Creation completed without reaching the held main write');
        }),
      ]);
      const loser = await postCreate(body);
      expect(loser._getStatusCode()).toBe(409);
      releaseMainWrite.resolve();
      const responses = [await winner, loser];

      const statuses = responses.map(res => res._getStatusCode()).sort((a, b) => a - b);
      // Exactly one creation succeeds; the other client sees the saved row or a concurrent-create conflict.
      expect([
        [200, 201],
        [201, 409],
      ]).toContainEqual(statuses);
      expect(await Artifact.countDocuments({ id })).toBe(1);
      expect(await ArtifactContent.countDocuments({ artifactId: id })).toBe(1);
      expect(await ArtifactVersion.countDocuments({ artifactId: id })).toBe(1);
    } finally {
      releaseMainWrite.resolve();
      await Promise.allSettled([winner]);
    }
  });

  it('answers a later repeat create by the same user with the saved row', async () => {
    const id = 'artifact_html_landing-page_1733300000456_0';
    const body = { id, type: 'html', title: 'Landing page', content: '<html></html>' };

    expect((await postCreate(body))._getStatusCode()).toBe(201);
    const repeat = await postCreate(body);

    expect(repeat._getStatusCode()).toBe(200);
    expect(repeat._getJSONData().artifact.id).toBe(id);
    expect(await Artifact.countDocuments({ id })).toBe(1);
  });
});
