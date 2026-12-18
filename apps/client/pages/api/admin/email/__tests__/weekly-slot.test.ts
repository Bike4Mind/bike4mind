// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { ApiKeyScope } from '@bike4mind/common';

type RouteFn = (req: unknown, res: unknown) => unknown;

const h = vi.hoisted(() => ({
  adminApiOptions: [] as unknown[],
  audit: vi.fn(),
  settingChange: vi.fn(),
  findSetting: vi.fn(),
  upsertSetting: vi.fn(),
  deleteSetting: vi.fn(),
  invalidate: vi.fn(),
  findById: vi.fn(),
  findScheduled: vi.fn(),
  claimForReschedule: vi.fn(),
}));

vi.mock('@server/middlewares/adminApi', () => ({
  adminApi: (options: unknown) => {
    h.adminApiOptions.push(options);
    const routes: Record<string, RouteFn> = {};
    const chain = Object.assign(
      (req: unknown, res: unknown) => routes[(req as { method?: string }).method ?? 'GET']?.(req, res),
      {
        get: (fn: RouteFn) => ((routes.GET = fn), chain),
        put: (fn: RouteFn) => ((routes.PUT = fn), chain),
      }
    );
    return chain;
  },
}));
vi.mock('@bike4mind/database', () => ({
  emailJobRepository: {
    findById: h.findById,
    findScheduled: h.findScheduled,
    claimForReschedule: h.claimForReschedule,
  },
  withTransaction: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@bike4mind/database/infra', () => ({
  AdminSettings: {
    findOne: (...args: unknown[]) => ({ lean: () => h.findSetting(...args) }),
    findOneAndUpdate: h.upsertSetting,
    deleteOne: h.deleteSetting,
  },
}));
vi.mock('@bike4mind/utils', () => ({ invalidateSettingsCache: h.invalidate }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({ recordAdminActionFromRequest: h.audit }));
vi.mock('@bike4mind/server-utils/utils/adminSettingsAudit', () => ({ recordAdminSettingChange: h.settingChange }));

import handler from '../weekly-slot';

type Handler = (req: unknown, res: unknown) => Promise<void>;

const call = async (method: 'GET' | 'PUT', body: Record<string, unknown> = {}) => {
  const { req, res } = createMocks({ method, body });
  (req as Record<string, unknown>).user = { id: 'admin-1', isAdmin: true };
  await (handler as unknown as Handler)(req, res);
  return { req, res };
};

const tuesday9 = { weekday: 'tuesday', time: '09:00', timeZone: 'America/Chicago' };
const wednesday1030 = { weekday: 'wednesday', time: '10:30', timeZone: 'America/Chicago' };
const updatedAt = new Date('2026-12-01T00:00:00Z');
const onSlotJob = {
  id: 'job-1',
  name: 'Week 51',
  status: 'scheduled',
  scheduledAt: new Date('2026-12-22T15:00:00Z'),
  updatedAt,
};
const customJob = {
  id: 'job-2',
  name: 'Holiday hours',
  status: 'scheduled',
  scheduledAt: new Date('2026-12-24T14:00:00Z'),
  updatedAt,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  // Fri 2026-12-18 12:00 CST
  vi.setSystemTime(new Date('2026-12-18T18:00:00Z'));
  h.findSetting.mockResolvedValue({ settingName: 'emailCampaignWeeklySlot', settingValue: tuesday9 });
  h.findScheduled.mockResolvedValue([onSlotJob, customJob]);
  h.findById.mockImplementation(async (id: string) => [onSlotJob, customJob].find(job => job.id === id) ?? null);
  h.claimForReschedule.mockImplementation(async (id: string) => ({ id }));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('/api/admin/email/weekly-slot', () => {
  it('is gated like the campaign routes, for signed-in admins only', () => {
    expect(h.adminApiOptions[0]).toEqual({
      auth: 'jwtOnly',
      adminPermissions: { GET: 'support:read', PUT: 'settings:manage' },
      requiredScopes: [ApiKeyScope.ADMIN],
    });
  });

  it('GET returns the slot, its next occurrence and which scheduled campaigns sit on it', async () => {
    const { res } = await call('GET');

    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData()).toEqual({
      slot: tuesday9,
      nextOccurrence: '2026-12-22T15:00:00.000Z',
      scheduledCampaigns: [
        { id: 'job-1', name: 'Week 51', scheduledAt: '2026-12-22T15:00:00.000Z', onSlot: true },
        { id: 'job-2', name: 'Holiday hours', scheduledAt: '2026-12-24T14:00:00.000Z', onSlot: false },
      ],
    });
  });

  it('GET reports an unset slot as null', async () => {
    h.findSetting.mockResolvedValue(null);
    const { res } = await call('GET');

    expect(res._getJSONData()).toMatchObject({ slot: null, nextOccurrence: null });
    expect(res._getJSONData().scheduledCampaigns.every((c: { onSlot: boolean }) => !c.onSlot)).toBe(true);
  });

  it('PUT rejects an unknown time zone without writing', async () => {
    await expect(call('PUT', { slot: { ...tuesday9, timeZone: 'Mars/Base' } })).rejects.toThrow(/Unknown time zone/);
    expect(h.upsertSetting).not.toHaveBeenCalled();
  });

  it('PUT saves the slot, audits it, and moves the chosen campaigns within their week', async () => {
    const { res } = await call('PUT', { slot: wednesday1030, moveCampaignIds: ['job-1'] });

    expect(h.upsertSetting).toHaveBeenCalledWith(
      { settingName: 'emailCampaignWeeklySlot' },
      { $set: { settingValue: wednesday1030 } },
      { upsert: true, returnDocument: 'after', runValidators: true }
    );
    expect(h.settingChange).toHaveBeenCalledWith(expect.anything(), {
      settingName: 'emailCampaignWeeklySlot',
      before: tuesday9,
      after: wednesday1030,
    });
    expect(h.invalidate).toHaveBeenCalledWith('emailCampaignWeeklySlot');
    expect(h.claimForReschedule).toHaveBeenCalledWith('job-1', updatedAt, new Date('2026-12-23T16:30:00.000Z'));
    expect(h.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'email.job.rescheduled',
        details: { from: '2026-12-22T15:00:00.000Z', to: '2026-12-23T16:30:00.000Z' },
      })
    );
    expect(res._getJSONData()).toMatchObject({
      slot: wednesday1030,
      nextOccurrence: '2026-12-23T16:30:00.000Z',
      moved: [{ id: 'job-1', scheduledAt: '2026-12-23T16:30:00.000Z' }],
      skipped: [],
    });
  });

  it('PUT skips campaigns that left the scheduled state or changed meanwhile', async () => {
    h.findById.mockImplementation(async (id: string) =>
      id === 'job-1' ? { ...onSlotJob, status: 'queued' } : id === 'job-2' ? customJob : null
    );
    h.claimForReschedule.mockResolvedValue(null);

    const { res } = await call('PUT', { slot: wednesday1030, moveCampaignIds: ['job-1', 'job-2', 'gone'] });

    expect(res._getJSONData()).toMatchObject({
      moved: [],
      skipped: [
        { id: 'job-1', reason: 'not_scheduled' },
        { id: 'job-2', reason: 'changed' },
        { id: 'gone', reason: 'not_scheduled' },
      ],
    });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it('PUT with a null slot removes it and never moves campaigns', async () => {
    const { res } = await call('PUT', { slot: null, moveCampaignIds: ['job-1'] });

    expect(h.deleteSetting).toHaveBeenCalledWith({ settingName: 'emailCampaignWeeklySlot' }, { hardDelete: true });
    expect(h.claimForReschedule).not.toHaveBeenCalled();
    expect(res._getJSONData()).toMatchObject({ slot: null, nextOccurrence: null, moved: [] });
  });
});
