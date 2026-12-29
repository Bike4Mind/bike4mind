import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMocks } from 'node-mocks-http';

const { mockEmitGearStarted, baseApiOptions } = vi.hoisted(() => ({
  mockEmitGearStarted: vi.fn(),
  baseApiOptions: [] as unknown[],
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.push(options);
    return { post: (fn: unknown) => fn };
  },
}));
vi.mock('@server/middlewares/asyncHandler', () => ({ asyncHandler: (fn: unknown) => fn }));
vi.mock('@server/analytics/gearEvents', () => ({ emitGearStarted: mockEmitGearStarted }));

import handler from '../start';

async function start(body: unknown, user: { id: string } | null = { id: 'u1' }) {
  const { req, res } = createMocks({ method: 'POST', body: body as Record<string, unknown> });
  if (user) Object.assign(req, { user });
  await (handler as unknown as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return res;
}

beforeEach(() => mockEmitGearStarted.mockReset());

describe('POST /api/gears/start', () => {
  it('refuses API keys', () => {
    expect(baseApiOptions).toEqual([expect.objectContaining({ auth: 'jwtOnly' })]);
  });

  it('reports the gear with its kind and answers 204', async () => {
    const res = await start({ key: 'voice' });
    expect(res._getStatusCode()).toBe(204);
    expect(mockEmitGearStarted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: { id: 'u1' } }),
      'voice',
      'skill'
    );
  });

  it('401s without a user', async () => {
    expect((await start({ key: 'voice' }, null))._getStatusCode()).toBe(401);
    expect(mockEmitGearStarted).not.toHaveBeenCalled();
  });

  it.each([{ key: 'not-a-gear' }, {}, undefined])('400s on %j', async body => {
    expect((await start(body))._getStatusCode()).toBe(400);
    expect(mockEmitGearStarted).not.toHaveBeenCalled();
  });
});
