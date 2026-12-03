// @vitest-environment node
/**
 * Integration test for GET /api/v1/video-generations/{id} and POST .../cancel through the real next-connect chain
 * (nextRouteForContract -> apiKeyAuth -> scope check -> validation -> handler). The repository and the
 * generation-job engine are mocked: their behaviour is covered in services and database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyScope, CreditHolderType } from '@bike4mind/common';
import {
  asUser,
  fire,
  h,
  JOB_ID,
  resetHarness,
  validateWithScopes,
  videoJob,
} from '@server/generations/__test__/routeHarness';

vi.mock('@bike4mind/server-utils/utils/apiKeyTrust', () => ({
  resolveUntrustedKeyLimits: async (_owner: unknown, key: { rateLimit: unknown }) => ({
    rateLimit: key.rateLimit,
    ownerUntrusted: false,
  }),
}));
vi.mock('@bike4mind/server-utils/utils/apiKeyRateLimitCheck', async orig =>
  (await import('@server/generations/__test__/routeHarness')).apiKeyRateLimitCheckMock(orig)
);
vi.mock('@bike4mind/server-utils/middlewares/rateLimit', async () =>
  (await import('@server/generations/__test__/routeHarness')).rateLimitMiddlewareMock()
);
vi.mock('@bike4mind/server-utils/utils/userRateTier', async () =>
  (await import('@server/generations/__test__/routeHarness')).userRateTierMock()
);
vi.mock('@bike4mind/server-utils/utils/orgAccess', async orig =>
  (await import('@server/generations/__test__/routeHarness')).orgAccessMock(orig)
);
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@bike4mind/services/userApiKeyService/validate', async orig =>
  (await import('@server/generations/__test__/routeHarness')).validateApiKeyMock(orig)
);
vi.mock('@bike4mind/database', async orig =>
  (await import('@server/generations/__test__/routeHarness')).databaseMock(orig)
);
vi.mock('@bike4mind/database/connect', async () =>
  (await import('@server/generations/__test__/routeHarness')).connectMock()
);
vi.mock('@bike4mind/database/models/ai/GenerationJobModel', async orig =>
  (await import('@server/generations/__test__/routeHarness')).generationJobModelMock(orig)
);
vi.mock('@bike4mind/database/models/auth/UserModel', async orig =>
  (await import('@server/generations/__test__/routeHarness')).userModelMock(orig)
);
vi.mock('@bike4mind/server-utils/generationJobs/wiring', async () =>
  (await import('@server/generations/__test__/routeHarness')).wiringMock()
);
vi.mock('@bike4mind/server-utils/generations/signOutputUrl', async () =>
  (await import('@server/generations/__test__/routeHarness')).signOutputUrlMock()
);
vi.mock('@server/auth/auth', async orig => (await import('@server/generations/__test__/routeHarness')).authMock(orig));

import getHandler from '../video-generations/[id]/index';
import cancelHandler from '../video-generations/[id]/cancel';

const get = (id: string) => fire({ url: `/api/v1/video-generations/${id}`, query: { id } });
const cancel = (id: string) =>
  fire({ method: 'POST', url: `/api/v1/video-generations/${id}/cancel`, query: { id }, body: {} });

describe('GET /api/v1/video-generations/{id}', () => {
  beforeEach(() => {
    resetHarness();
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
  });

  it('returns the caller own job', async () => {
    h.findById.mockResolvedValue(videoJob());
    const { req, res } = get(JOB_ID);
    await getHandler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toMatchObject({ id: JOB_ID, state: 'pending', output: null });
  });

  it("404s another member's job in the same org", async () => {
    h.findById.mockResolvedValue(
      videoJob({ ownerType: CreditHolderType.Organization, ownerId: 'org-1', requestedBy: 'member-b' })
    );
    asUser('user-1', 'org-1');
    const { req, res } = get(JOB_ID);
    await getHandler(req, res);
    expect(res._getStatusCode()).toBe(404);
    expect(res._getJSONData()).not.toHaveProperty('prompt');
  });

  it('404s a malformed id without querying', async () => {
    const { req, res } = get('nope');
    await getHandler(req, res);
    expect(res._getStatusCode()).toBe(404);
    expect(h.findById).not.toHaveBeenCalled();
  });

  it('re-signs the output url on each read', async () => {
    const done = videoJob({
      state: 'succeeded',
      payload: {
        ...videoJob().payload,
        output: {
          location: 'files',
          s3Key: 'k.mp4',
          fileId: 'f1',
          contentType: 'video/mp4',
          bytes: 1,
          durationSeconds: 6,
        },
      },
    });
    h.findById.mockResolvedValue(done);
    let signCount = 0;
    h.sign.mockImplementation(async () => ({ availability: 'ready', url: `https://signed.example/${++signCount}` }));
    const first = get(JOB_ID);
    await getHandler(first.req, first.res);
    const second = get(JOB_ID);
    await getHandler(second.req, second.res);
    expect(first.res._getJSONData().output.url).not.toBe(second.res._getJSONData().output.url);
    expect(h.sign).toHaveBeenCalledTimes(2);
  });

  it('tells the client to stop polling once the output can never be served', async () => {
    h.findById.mockResolvedValue(
      videoJob({
        state: 'succeeded',
        payload: {
          ...videoJob().payload,
          output: {
            location: 'files',
            s3Key: 'k.mp4',
            fileId: 'f1',
            contentType: 'video/mp4',
            bytes: 1,
            durationSeconds: 6,
          },
        },
      })
    );
    h.sign.mockResolvedValue({ availability: 'unavailable' });
    const { req, res } = get(JOB_ID);
    await getHandler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().output).toMatchObject({ availability: 'unavailable', url: null, expires_at: null });
  });

  it('403s a key without ai:generate', async () => {
    validateWithScopes([ApiKeyScope.READ_FILES]);
    const { req, res } = get(JOB_ID);
    await getHandler(req, res);
    expect(res._getStatusCode()).toBe(403);
  });
});

describe('POST /api/v1/video-generations/{id}/cancel', () => {
  beforeEach(() => {
    resetHarness();
    validateWithScopes([ApiKeyScope.AI_GENERATE]);
  });

  it('requests cancellation of a running job and returns it', async () => {
    h.findById.mockResolvedValue(videoJob({ state: 'running' }));
    h.requestCancel.mockResolvedValue({
      status: 'requested',
      job: videoJob({ state: 'running', cancelRequested: true }),
    });
    const { req, res } = cancel(JOB_ID);
    await cancelHandler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(h.requestCancel).toHaveBeenCalledWith(expect.objectContaining({ id: JOB_ID }));
    expect(res._getJSONData()).toMatchObject({ id: JOB_ID, state: 'running' });
  });

  it('cancel during storing returns 200 with the job as-is when the engine declines the cancel', async () => {
    const storing = videoJob({ state: 'storing', updatedAt: new Date('2026-10-06T00:05:00Z') });
    h.findById.mockResolvedValue(storing);
    h.requestCancel.mockResolvedValue({ status: 'unchanged', job: null });
    const { req, res } = cancel(JOB_ID);
    await cancelHandler(req, res);
    expect(res._getStatusCode()).toBe(200);
    expect(h.requestCancel).toHaveBeenCalledWith(expect.objectContaining({ id: JOB_ID }));
    // The response renders the job read before the cancel, unchanged, rather than a cancelled or failed one.
    expect(res._getJSONData()).toMatchObject({
      id: JOB_ID,
      state: 'storing',
      error: null,
      updated_at: '2026-10-06T00:05:00.000Z',
    });
  });

  it('404s cancel of a malformed id without querying or cancelling', async () => {
    const { req, res } = cancel('nope');
    await cancelHandler(req, res);
    expect(res._getStatusCode()).toBe(404);
    expect(h.findById).not.toHaveBeenCalled();
    expect(h.requestCancel).not.toHaveBeenCalled();
  });

  it("404s cancel of another user's job", async () => {
    h.findById.mockResolvedValue(videoJob({ requestedBy: 'someone-else' }));
    const { req, res } = cancel(JOB_ID);
    await cancelHandler(req, res);
    expect(res._getStatusCode()).toBe(404);
    expect(h.requestCancel).not.toHaveBeenCalled();
  });
});
