import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../../../packages/database/src/__test__/createMongoServer';
import {
  AdminSettings,
  EmailJob,
  EmailSendAttempt,
  EmailTemplate,
  GearPromotion,
  GearPromotionCampaign,
  User,
} from '@bike4mind/database';
import { gearPromotionRepository } from '@bike4mind/database/models/content/GearPromotionModel';
import { recomputeCampaignPools } from '@bike4mind/server-utils/gearPromotions/campaignPools';
import {
  HUMAN_ACTIVATION_REQUIRED,
  recountGearPromotion,
  transitionGearPromotion,
} from '@server/services/gears/promotionAdmin';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

// The campaign bonus admin routes against a real replica set (status changes run in a transaction).
// baseApi is replaced by a recorder, so adminApi's real permission guard runs before each handler;
// the audience resolver and the audit writer are stubbed.

type Middleware = (req: unknown, res: unknown, next: () => void) => unknown;
type Handler = (req: unknown, res: unknown) => Promise<unknown>;
type Route = { options: Record<string, unknown>; middleware: Middleware[]; handlers: Record<string, Handler> };

const mocks = vi.hoisted(() => ({
  routes: [] as Route[],
  audience: 0,
  /** How many of the audience are on a staff domain. */
  staff: 0,
  /** Subscribers without an account, all on a staff domain. */
  staffSubscribers: 0,
  audit: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: Record<string, unknown>) => {
    const route: Route = { options, middleware: [], handlers: {} };
    mocks.routes.push(route);
    const chain = {
      use: (fn: Middleware) => (route.middleware.push(fn), chain),
      ...Object.fromEntries(
        ['get', 'post', 'put', 'patch', 'delete'].map(method => [
          method,
          (fn: Handler) => ((route.handlers[method.toUpperCase()] = fn), chain),
        ])
      ),
    };
    return chain;
  },
}));

vi.mock('@bike4mind/server-utils/email/emailRecipients', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/email/emailRecipients')>()),
  configuredInternalStaffDomains: () => ['staff.example'],
  resolveEligibleRecipients: async () => [
    ...Array.from({ length: mocks.audience }, (_, i) => ({
      id: `u${i}`,
      type: 'user',
      email: `u${i}@${i < mocks.staff ? 'staff.example' : 'example.com'}`,
    })),
    ...Array.from({ length: mocks.staffSubscribers }, (_, i) => ({
      id: `s${i}`,
      type: 'subscriber',
      email: `s${i}@staff.example`,
    })),
  ],
}));

vi.mock('@bike4mind/server-utils/utils/adminAudit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/utils/adminAudit')>()),
  recordAdminActionFromRequest: mocks.audit,
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const VOICE = 'b4m.voice.call_completed';

let replSet: MongoMemoryReplSet;
const route = {} as Record<
  'list' | 'item' | 'activate' | 'recount' | 'pause' | 'resume' | 'end' | 'ceiling' | 'channel' | 'preview',
  Route
>;

const importRoute = async (name: keyof typeof route, load: () => Promise<unknown>) => {
  await load();
  route[name] = mocks.routes[mocks.routes.length - 1];
};

beforeAll(async () => {
  replSet = await createMongoReplSet();
  await mongoose.connect(replSet.getUri(), { autoIndex: false });
  await importRoute('list', () => import('../index'));
  await importRoute('item', () => import('../[id]/index'));
  await importRoute('activate', () => import('../[id]/activate'));
  await importRoute('recount', () => import('../[id]/recount'));
  await importRoute('pause', () => import('../[id]/pause'));
  await importRoute('resume', () => import('../[id]/resume'));
  await importRoute('end', () => import('../[id]/end'));
  await importRoute('ceiling', () => import('../campaigns/[channel]/[id]'));
  await importRoute('channel', () => import('../campaigns/[channel]/index'));
  await importRoute('preview', () => import('../../email/jobs/[id]/preview-for-user'));
  await settleAutoIndexBuilds(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

beforeEach(async () => {
  await Promise.all([GearPromotion.createIndexes(), GearPromotionCampaign.createIndexes()]);
  mocks.audience = 200;
  mocks.staff = 0;
  mocks.staffSubscribers = 0;
  mocks.audit.mockReset();
  process.env.APP_URL = 'https://app.example.com';
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

type Caller = { permissions: string[]; isAdmin?: boolean; headers?: Record<string, string> };
const MANAGER: Caller = { permissions: ['email:manage'] };
const SENDER: Caller = { permissions: ['email:manage', 'email:send'] };
const DESKTOP: Caller = { ...SENDER, headers: { 'user-agent': 'b4m-desktop/1.0.0' } };
const READER: Caller = { permissions: ['support:read'] };

async function call(
  target: Route,
  method: string,
  { query = {}, body, as = SENDER }: { query?: Record<string, string>; body?: unknown; as?: Caller } = {}
) {
  const { req, res } = createMocks({
    method: method as 'GET',
    query,
    body: body as Record<string, unknown>,
    headers: as.headers,
  });
  Object.assign(req, {
    user: {
      id: 'admin-1',
      name: 'Admin',
      username: 'admin',
      isAdmin: as.isAdmin ?? false,
      adminPermissions: as.permissions,
    },
  });
  try {
    for (const middleware of target.middleware) await middleware(req, res, () => undefined);
    await target.handlers[method](req, res);
  } catch (error) {
    const { statusCode, message, additionalInfo } = error as {
      statusCode?: number;
      message: string;
      additionalInfo?: Record<string, unknown>;
    };
    if (!statusCode) throw error;
    return { status: statusCode, body: { error: message, ...additionalInfo } as Record<string, unknown> };
  }
  const raw = res._getData();
  return { status: res._getStatusCode(), body: (raw ? JSON.parse(raw) : {}) as Record<string, unknown> };
}

const seedCampaign = async () => {
  const template = await EmailTemplate.create({
    name: 'Newsletter',
    slug: `newsletter-${randomUUID()}`,
    subject: 'News {{gearLink}}',
    htmlContent:
      '<a href="{{gearLink}}">a</a><a href="{{gearLink:image-dec20}}">b</a><a href="{{gearLink:nope}}">c</a>',
    category: 'marketing',
    createdBy: 'admin-1',
  });
  const job = await EmailJob.create({
    name: 'Weekly newsletter',
    templateId: String(template._id),
    category: 'marketing',
    recipientFilter: { allUsers: true },
    scheduledAt: new Date('2026-12-18T15:00:00Z'),
    createdBy: 'admin-1',
  });
  return { channel: 'email' as const, id: String(job._id) };
};

const draftBody = (campaignRef: { channel: 'email'; id: string }, overrides: Record<string, unknown> = {}) => ({
  campaignRef,
  trigger: { kind: 'action', action: VOICE, params: {} },
  reward: { kind: 'credits', amount: 500 },
  startsAt: new Date(Date.now() - DAY_MS).toISOString(),
  endsAt: new Date(Date.now() + 7 * DAY_MS).toISOString(),
  title: 'Voice bonus',
  blurb: 'Finish a voice call of 30 seconds or more.',
  ...overrides,
});

const createDraft = async (campaignRef: { channel: 'email'; id: string }, overrides: Record<string, unknown> = {}) => {
  const created = await call(route.list, 'POST', { body: draftBody(campaignRef, overrides) });
  expect(created.status).toBe(201);
  return created.body as { id: string; key: string };
};

const list = async (campaignRef: { channel: 'email'; id: string }) =>
  (await call(route.list, 'GET', { query: { channel: 'email', campaignId: campaignRef.id } })).body as {
    bonuses: { id: string; key: string; status: string; firstN: number | null; stats: Record<string, number> }[];
    summary: Record<string, number | null>;
  };

const activate = (id: string, confirmMaxSpend: number, as: Caller = SENDER) =>
  call(route.activate, 'POST', { query: { id }, body: { confirmMaxSpend }, as });

describe('sign-in only', () => {
  it('declares every route jwtOnly, so an API key is never a credential for it', () => {
    for (const name of [
      'list',
      'item',
      'activate',
      'recount',
      'pause',
      'resume',
      'end',
      'ceiling',
      'channel',
    ] as const) {
      expect(route[name].options.auth, name).toBe('jwtOnly');
    }
  });

  it('refuses activation by an agent (MCP or chat) even when the service is called directly', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    for (const actor of ['apiKey', 'mcp', 'chat'] as const) {
      await expect(
        transitionGearPromotion({
          id,
          transition: 'activate',
          actor,
          userId: 'agent',
          confirmMaxSpend: 100_000,
          audit: async () => {},
        })
      ).rejects.toMatchObject({ statusCode: 403, additionalInfo: { errorCode: HUMAN_ACTIVATION_REQUIRED } });
    }
    expect((await GearPromotion.findById(id))?.status).toBe('draft');
  });
});

describe('permissions', () => {
  it('lets email:manage draft and edit but not activate, pause or end', async () => {
    const campaign = await seedCampaign();
    const created = await call(route.list, 'POST', { body: draftBody(campaign), as: MANAGER });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    expect((await call(route.item, 'PATCH', { query: { id }, body: { title: 'Renamed' }, as: MANAGER })).status).toBe(
      200
    );

    const refused = await activate(id, 100_000, MANAGER);
    expect(refused.status).toBe(403);
    expect(refused.body.required_any_of).toEqual(['settings:manage', 'email:send']);
    for (const name of ['pause', 'resume', 'end'] as const) {
      expect((await call(route[name], 'POST', { query: { id }, as: MANAGER })).status).toBe(403);
    }
    expect((await GearPromotion.findById(id))?.status).toBe('draft');
  });

  it('lets email:send activate', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    const activated = await activate(id, 100_000, { permissions: ['email:send'] });
    expect(activated.status).toBe(200);
    expect(activated.body.status).toBe('active');
  });

  it('refuses Desktop activating a bonus, even for a user holding email:send', async () => {
    const { id } = await createDraft(await seedCampaign());
    expect(await activate(id, 100_000, DESKTOP)).toMatchObject({
      status: 403,
      body: { errorCode: HUMAN_ACTIVATION_REQUIRED },
    });
    expect((await GearPromotion.findById(id))?.status).toBe('draft');
  });

  it('lets a support reader list but not write', async () => {
    const campaign = await seedCampaign();
    expect(
      (await call(route.list, 'GET', { query: { channel: 'email', campaignId: campaign.id }, as: READER })).status
    ).toBe(200);
    expect((await call(route.list, 'POST', { body: draftBody(campaign), as: READER })).status).toBe(403);
    expect(
      (
        await call(route.ceiling, 'PUT', {
          query: { channel: 'email', id: campaign.id },
          body: { perPersonMaxCredits: 900 },
          as: READER,
        })
      ).status
    ).toBe(403);
  });
});

describe('validation', () => {
  it.each([
    ['an unknown action', { trigger: { kind: 'action', action: 'b4m.image.created', params: {} } }, 'trigger.action'],
    [
      'an action id that is not namespaced',
      { trigger: { kind: 'action', action: 'voice', params: {} } },
      'trigger.action',
    ],
    [
      'params the action does not take',
      { trigger: { kind: 'action', action: VOICE, params: { colour: 'red' } } },
      'trigger.params',
    ],
    ['a reward kind this deploy cannot pay', { reward: { kind: 'badge', id: 'x' } }, 'reward.kind'],
    ['a bonus above the platform per-person limit', { reward: { kind: 'credits', amount: 10_001 } }, 'reward.amount'],
    ['a first N that is not a whole number', { firstN: 2.5 }, 'firstN'],
    ['Ends before Starts', { endsAt: new Date(Date.now() - 2 * DAY_MS).toISOString() }, 'endsAt'],
    ['a key that is not a slug', { key: 'Voice Dec' }, 'key'],
    ['a null Starts, which would otherwise read as 1970', { startsAt: null }, 'startsAt'],
    ['an empty time zone', { timeZone: '' }, 'timeZone'],
    ['a time zone that does not exist', { timeZone: 'Mars/Base' }, 'timeZone'],
    ['a time zone in non-canonical casing', { timeZone: 'utc' }, 'timeZone'],
  ])('refuses %s', async (_label, overrides, field) => {
    const campaign = await seedCampaign();
    const response = await call(route.list, 'POST', { body: draftBody(campaign, overrides) });
    expect(response.status).toBe(400);
    expect(response.body.field).toBe(field);
    expect(await GearPromotion.countDocuments()).toBe(0);
  });

  it('refuses a campaign that does not exist', async () => {
    const response = await call(route.list, 'POST', {
      body: draftBody({ channel: 'email', id: new mongoose.Types.ObjectId().toHexString() }),
    });
    expect(response.status).toBe(400);
    expect(response.body.field).toBe('campaignRef');
  });

  it('fills the voice minimum from the admin setting and generates a key from the campaign date', async () => {
    await AdminSettings.create({ settingName: 'gearPromotionDefaultMinSeconds', settingValue: '45' });
    const campaign = await seedCampaign();
    const first = await createDraft(campaign);
    const second = await createDraft(campaign);
    expect(first.key).toBe('voice-dec18');
    expect(second.key).toBe('voice-dec18-2');
    const stored = await GearPromotion.findById(first.id).lean();
    expect(stored?.trigger).toEqual({ kind: 'action', action: VOICE, params: { minConnectedSeconds: 45 } });
  });
});

describe('computed max spend and campaign totals', () => {
  it('sums two bonuses on one campaign, with and without first N', async () => {
    const campaign = await seedCampaign();
    const voice = await createDraft(campaign);
    await createDraft(campaign, { key: 'image-dec20', reward: { kind: 'credits', amount: 300 }, firstN: 50 });

    const view = await list(campaign);
    expect(view.bonuses.map(bonus => [bonus.key, bonus.stats.maxSpend, bonus.firstN])).toEqual([
      ['voice-dec18', 200 * 500, null],
      ['image-dec20', 50 * 300, 50],
    ]);
    expect(view.summary).toMatchObject({
      bonuses: 2,
      drafts: 2,
      active: 0,
      recipients: 200,
      totalMaxCredits: 100_000 + 15_000,
      activeMaxCredits: 0,
      perPersonMaxCredits: null,
    });

    expect((await activate(voice.id, 100_000)).status).toBe(200);
    expect((await list(campaign)).summary).toMatchObject({ active: 1, drafts: 1, activeMaxCredits: 100_000 });
  });

  it('accepts a 100,000-person audience with the safety ceiling off by default', async () => {
    mocks.audience = 100_000;
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    const activated = await activate(id, 50_000_000);
    expect(activated.status).toBe(200);
    expect(activated.body.maxSpend).toBe(50_000_000);
  });

  it('refuses activation over the safety ceiling when it is set, naming both numbers', async () => {
    await AdminSettings.create({ settingName: 'gearPromotionMaxPool', settingValue: '50000' });
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    const refused = await activate(id, 100_000);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('This bonus could spend 100,000; the platform limit is 50,000.');
    expect((await GearPromotion.findById(id))?.status).toBe('draft');
  });

  it('requires the typed max spend to match the count at activation', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    mocks.audience = 210; // sign-ups since the draft was saved
    const stale = await activate(id, 100_000);
    expect(stale.status).toBe(400);
    expect(stale.body).toMatchObject({ field: 'confirmMaxSpend', maxSpend: 105_000, recipients: 210 });
    expect((await activate(id, 105_000)).status).toBe(200);
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({
      maxCredits: 105_000,
      recipients: 210,
      confirmedMaxCredits: 105_000,
    });
  });

  it('re-caps on the delivered recipients when the send completes, never below what was granted', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    await activate(id, 100_000);
    await EmailSendAttempt.insertMany(
      ['delivered', 'delivered', 'opened', 'bounced'].map(status => ({
        jobId: campaign.id,
        recipientId: randomUUID(),
        recipientType: 'user',
        recipientEmail: `${randomUUID()}@example.com`,
        trackingToken: randomUUID(),
        status,
      }))
    );

    await recomputeCampaignPools(campaign);
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({ recipients: 3, maxCredits: 1_500 });

    await GearPromotion.updateOne({ _id: id }, { $set: { 'granted.credits': 2_000, 'granted.claims': 4 } });
    await recomputeCampaignPools(campaign);
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(2_000);
    expect((await list(campaign)).summary.recipients).toBe(3);
  });

  it('never raises a running bonus above the max spend confirmed at activation', async () => {
    mocks.audience = 2;
    const campaign = await seedCampaign();
    const running = await createDraft(campaign);
    const draft = await createDraft(campaign, { key: 'image-dec20' });
    expect((await activate(running.id, 1_000)).status).toBe(200);
    // The send reached more people than the estimate the admin confirmed.
    await EmailSendAttempt.insertMany(
      Array.from({ length: 5 }, () => ({
        jobId: campaign.id,
        recipientId: randomUUID(),
        recipientType: 'user',
        recipientEmail: `${randomUUID()}@example.com`,
        trackingToken: randomUUID(),
        status: 'delivered',
      }))
    );

    await recomputeCampaignPools(campaign);
    expect((await GearPromotion.findById(running.id).lean())?.pool).toMatchObject({ recipients: 5, maxCredits: 1_000 });
    // A draft follows the delivered count; activating it confirms the new number.
    expect((await GearPromotion.findById(draft.id).lean())?.pool).toMatchObject({ recipients: 5, maxCredits: 2_500 });
    expect((await activate(draft.id, 2_500)).status).toBe(200);
  });

  it('keeps the confirmed cap when activation commits between a recount read and its write', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    const deliver = (count: number) =>
      EmailSendAttempt.insertMany(
        Array.from({ length: count }, () => ({
          jobId: campaign.id,
          recipientId: randomUUID(),
          recipientType: 'user',
          recipientEmail: `${randomUUID()}@example.com`,
          trackingToken: randomUUID(),
          status: 'delivered',
        }))
      );
    await deliver(5);
    // The recount runs when the send completes, so the delivered count is final.
    await EmailJob.updateOne({ _id: campaign.id }, { $set: { status: 'completed' } });
    // The recount lists the bonus while it is still a draft; then activation confirms 5 x 500 and
    // three more deliveries land before the recount writes its (now stale) draft cap of 8 x 500.
    const draftSnapshot = await gearPromotionRepository.listByCampaign(campaign);
    let interleaved = false;
    const listSpy = vi.spyOn(gearPromotionRepository, 'listByCampaign').mockImplementationOnce(async () => {
      interleaved = true;
      expect((await activate(id, 2_500)).status).toBe(200);
      await deliver(3);
      return draftSnapshot;
    });

    try {
      await recomputeCampaignPools(campaign);
    } finally {
      listSpy.mockRestore();
    }

    expect(interleaved).toBe(true);
    expect(draftSnapshot[0]?.status).toBe('draft');
    expect(await GearPromotion.findById(id).lean()).toMatchObject({
      status: 'active',
      pool: { recipients: 8, maxCredits: 2_500 },
    });
  });

  it('leaves an ended bonus as it was and keeps the granted floor on a running one', async () => {
    const campaign = await seedCampaign();
    const ended = await createDraft(campaign);
    const running = await createDraft(campaign, { key: 'image-dec20' });
    await activate(ended.id, 100_000);
    await activate(running.id, 100_000);
    await GearPromotion.updateOne({ _id: ended.id }, { $set: { status: 'ended' } });
    await GearPromotion.updateOne({ _id: running.id }, { $set: { 'granted.credits': 4_000, 'granted.claims': 8 } });
    await EmailSendAttempt.create({
      jobId: campaign.id,
      recipientId: randomUUID(),
      recipientType: 'user',
      recipientEmail: `${randomUUID()}@example.com`,
      trackingToken: randomUUID(),
      status: 'delivered',
    });

    await recomputeCampaignPools(campaign);

    expect((await GearPromotion.findById(ended.id).lean())?.pool?.maxCredits).toBe(100_000);
    expect((await GearPromotion.findById(running.id).lean())?.pool).toMatchObject({ recipients: 1, maxCredits: 4_000 });
  });

  it('leaves every bonus as it was while the campaign has reached only test addresses', async () => {
    const campaign = await seedCampaign();
    const running = await createDraft(campaign);
    const draft = await createDraft(campaign, { key: 'image-dec20' });
    await activate(running.id, 100_000);
    await EmailSendAttempt.create({
      jobId: campaign.id,
      recipientId: randomUUID(),
      recipientType: 'user',
      recipientEmail: `${randomUUID()}@example.com`,
      trackingToken: randomUUID(),
      status: 'delivered',
      isTestEmail: true,
    });

    await recomputeCampaignPools(campaign);

    expect((await GearPromotion.findById(running.id).lean())?.pool).toMatchObject({
      recipients: 200,
      maxCredits: 100_000,
    });
    expect((await GearPromotion.findById(draft.id).lean())?.pool).toMatchObject({
      recipients: 200,
      maxCredits: 100_000,
    });
  });
});

describe('staff counts', () => {
  const reach = (jobId: string, recipientId: string, domain: string) =>
    EmailSendAttempt.create({
      jobId,
      recipientId,
      recipientType: 'user',
      recipientEmail: `${recipientId}@${domain}`,
      trackingToken: randomUUID(),
      status: 'delivered',
    });

  const poolOf = async (id: string) => (await GearPromotion.findById(id).lean())?.pool;
  const edit = (id: string, body: Record<string, unknown>) => call(route.item, 'PATCH', { query: { id }, body });

  it('lists the staff share of recipients before, during and after a send', async () => {
    mocks.staff = 9;
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    const statsNow = async () => (await list(campaign)).bonuses[0].stats;
    expect(await statsNow()).toMatchObject({
      recipients: 200,
      recipientsStaff: 9,
      claimsStaff: 0,
      paidCreditsStaff: 0,
    });

    // Mid-send the audience estimate is the larger source, so both stored numbers come from it.
    await EmailJob.updateOne({ _id: campaign.id }, { $set: { status: 'processing' } });
    await reach(campaign.id, 'u0', 'staff.example');
    await reach(campaign.id, 'u1', 'staff.example');
    await reach(campaign.id, 'u2', 'example.com');
    expect((await activate(id, 100_000)).status).toBe(200);
    expect(await poolOf(id)).toMatchObject({ recipients: 200, recipientsStaff: 9 });
    // The list shows who the send has reached so far, not the stored estimate.
    expect(await statsNow()).toMatchObject({ recipients: 3, recipientsStaff: 2 });

    await EmailJob.updateOne({ _id: campaign.id }, { $set: { status: 'completed' } });
    await recomputeCampaignPools(campaign);
    expect(await statsNow()).toMatchObject({ recipients: 3, recipientsStaff: 2 });
  });

  it('lists the staff share of claims and credits', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    await activate(id, 100_000);
    await gearPromotionRepository.reserve(id, 500, new Date(), true);
    await gearPromotionRepository.reserve(id, 500);
    expect((await list(campaign)).bonuses[0].stats).toMatchObject({
      claims: 2,
      claimsStaff: 1,
      paidCredits: 1_000,
      paidCreditsStaff: 500,
    });
  });

  it('reads a bonus saved without staff counts as having none', async () => {
    const campaign = await seedCampaign();
    await createDraft(campaign);
    await GearPromotion.collection.updateMany({}, { $unset: { 'pool.recipientsStaff': '' } });
    expect((await list(campaign)).bonuses[0].stats).toMatchObject({ recipients: 200, recipientsStaff: 0 });
  });

  it('names the re-counted staff when activation refuses a stale max spend', async () => {
    const { id } = await createDraft(await seedCampaign());
    mocks.audience = 210;
    mocks.staff = 12;
    expect((await activate(id, 100_000)).body).toMatchObject({ recipients: 210, recipientsStaff: 12 });
  });

  it('stores the staff re-counted at activation, not the count the draft was saved with', async () => {
    const { id } = await createDraft(await seedCampaign());
    expect(await poolOf(id)).toMatchObject({ recipients: 200, recipientsStaff: 0 });
    mocks.audience = 210;
    mocks.staff = 12;
    expect((await activate(id, 105_000)).status).toBe(200);
    expect(await poolOf(id)).toMatchObject({ recipients: 210, recipientsStaff: 12 });
  });

  it.each([{ reward: { kind: 'credits', amount: 300 } }, { firstN: 50 }])(
    're-counts staff when a draft edit changes its max spend: %j',
    async body => {
      const { id } = await createDraft(await seedCampaign());
      mocks.staff = 7;
      expect((await edit(id, body)).status).toBe(200);
      expect(await poolOf(id)).toMatchObject({ recipients: 200, recipientsStaff: 7 });
    }
  );

  it('keeps the staff count when a first-N edit lands on a running bonus', async () => {
    mocks.staff = 9;
    const { id } = await createDraft(await seedCampaign(), { firstN: 10 });
    expect((await activate(id, 5_000)).status).toBe(200);
    mocks.staff = 20;
    expect((await edit(id, { firstN: 20 })).status).toBe(200);
    expect(await poolOf(id)).toMatchObject({ maxClaims: 20, recipients: 200, recipientsStaff: 9 });
  });

  it('refuses a first-N edit based on an older audience even when the cap stayed the same', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { firstN: 1 });
    expect((await activate(id, 500)).status).toBe(200);
    const before = await gearPromotionRepository.findById(id);
    await reach(campaign.id, 'u0', 'staff.example');
    await recomputeCampaignPools(campaign);
    const read = vi.spyOn(gearPromotionRepository, 'findById').mockResolvedValueOnce(before);
    try {
      expect((await edit(id, { firstN: 2 })).status).toBe(409);
    } finally {
      read.mockRestore();
    }

    expect(await poolOf(id)).toMatchObject({ maxClaims: 1, maxCredits: 500, recipients: 1, recipientsStaff: 1 });
    expect((await edit(id, { firstN: 2 })).status).toBe(200);
    expect(await poolOf(id)).toMatchObject({ maxClaims: 2, maxCredits: 500, recipients: 1, recipientsStaff: 1 });
  });

  it('re-caps against the amount and first-N limit committed after the recount listed the bonuses', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { firstN: 1 });
    const before = await gearPromotionRepository.listByCampaign(campaign);
    expect((await edit(id, { firstN: 3, reward: { kind: 'credits', amount: 900 } })).status).toBe(200);
    expect((await activate(id, 2_700)).status).toBe(200);
    await reach(campaign.id, 'u0', 'staff.example');
    await reach(campaign.id, 'u1', 'example.org');
    await reach(campaign.id, 'u2', 'example.org');
    const list = vi.spyOn(gearPromotionRepository, 'listByCampaign').mockResolvedValueOnce(before);
    try {
      await recomputeCampaignPools(campaign);
    } finally {
      list.mockRestore();
    }

    expect(await poolOf(id)).toMatchObject({
      maxClaims: 3,
      maxCredits: 2_700,
      confirmedMaxCredits: 2_700,
      recipients: 3,
      recipientsStaff: 1,
    });
  });

  it('stores the new staff count on a recount', async () => {
    mocks.staff = 9;
    const { id } = await createDraft(await seedCampaign());
    expect((await activate(id, 100_000)).status).toBe(200);
    mocks.audience = 210;
    mocks.staff = 12;
    const recounted = await call(route.recount, 'POST', { query: { id }, body: { confirmMaxSpend: 105_000 } });
    expect(recounted.status).toBe(200);
    expect(await poolOf(id)).toMatchObject({ recipients: 210, recipientsStaff: 12 });
  });

  it('takes both numbers from the delivered count when a send in progress has passed the estimate', async () => {
    mocks.audience = 2;
    mocks.staff = 1;
    const campaign = await seedCampaign();
    await EmailJob.updateOne({ _id: campaign.id }, { $set: { status: 'processing' } });
    await reach(campaign.id, 'u0', 'staff.example');
    await reach(campaign.id, 'u1', 'staff.example');
    await reach(campaign.id, 'u2', 'example.com');
    const { id } = await createDraft(campaign);
    expect(await poolOf(id)).toMatchObject({ recipients: 3, recipientsStaff: 2 });
  });

  it('leaves subscribers without an account out of both counts, even on a staff domain', async () => {
    mocks.staff = 9;
    mocks.staffSubscribers = 4;
    const { id } = await createDraft(await seedCampaign());
    expect(await poolOf(id)).toMatchObject({ recipients: 200, recipientsStaff: 9 });
  });
});

describe('recount a running bonus', () => {
  const deliver = (jobId: string, count: number) =>
    EmailSendAttempt.insertMany(
      Array.from({ length: count }, () => ({
        jobId,
        recipientId: randomUUID(),
        recipientType: 'user',
        recipientEmail: `${randomUUID()}@example.com`,
        trackingToken: randomUUID(),
        status: 'delivered',
      }))
    );
  const recount = (id: string, confirmMaxSpend: number, as: Caller = SENDER) =>
    call(route.recount, 'POST', { query: { id }, body: { confirmMaxSpend }, as });

  // A bonus activated before the confirmed cap existed, whose cap a recount then lowered to one person.
  const collapsedBonus = async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    await activate(id, 100_000);
    await GearPromotion.updateOne(
      { _id: id },
      { $set: { 'pool.recipients': 0, 'pool.maxCredits': 500 }, $unset: { 'pool.confirmedMaxCredits': 1 } }
    );
    await deliver(campaign.id, 5);
    await EmailJob.updateOne({ _id: campaign.id }, { $set: { status: 'completed' } });
    return { campaign, id };
  };

  it('restores the cap to the delivered count on the typed confirmation, audited strictly', async () => {
    const { campaign, id } = await collapsedBonus();

    const stale = await recount(id, 500);
    expect(stale.status).toBe(400);
    expect(stale.body).toMatchObject({ field: 'confirmMaxSpend', maxSpend: 2_500, recipients: 5 });
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(500);

    const restored = await recount(id, 2_500);
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ status: 'active', recipients: 5, maxSpend: 2_500 });
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({
      recipients: 5,
      maxCredits: 2_500,
      confirmedMaxCredits: 2_500,
    });
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'settings.gear_promotion.max_spend_recounted',
        changes: [{ field: 'maxSpend', before: 500, after: 2_500 }],
      })
    );

    // A later completion recount keeps it, and can take it no higher than what was just confirmed.
    await deliver(campaign.id, 3);
    await recomputeCampaignPools(campaign);
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({ recipients: 8, maxCredits: 2_500 });
  });

  it('recounts a paused bonus and keeps it paused', async () => {
    const { id } = await collapsedBonus();
    await call(route.pause, 'POST', { query: { id } });
    const restored = await recount(id, 2_500);
    expect(restored.status).toBe(200);
    expect(restored.body.status).toBe('paused');
  });

  it('needs email:send', async () => {
    const { id } = await collapsedBonus();
    const refused = await recount(id, 2_500, MANAGER);
    expect(refused.status).toBe(403);
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(500);
  });

  it('refuses Desktop, even for a user holding email:send', async () => {
    const { id } = await collapsedBonus();
    expect(await recount(id, 2_500, DESKTOP)).toMatchObject({
      status: 403,
      body: { errorCode: HUMAN_ACTIVATION_REQUIRED },
    });
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(500);
  });

  it('refuses an agent or a sender without email:send even when the service is called directly', async () => {
    const { id } = await collapsedBonus();
    for (const actor of ['apiKey', 'mcp', 'chat'] as const) {
      await expect(
        recountGearPromotion({
          id,
          sender: { actor, mayBroadSend: true },
          confirmMaxSpend: 2_500,
          audit: async () => {},
        })
      ).rejects.toMatchObject({ statusCode: 403, additionalInfo: { errorCode: HUMAN_ACTIVATION_REQUIRED } });
    }
    await expect(
      recountGearPromotion({
        id,
        sender: { actor: 'session', mayBroadSend: false },
        confirmMaxSpend: 2_500,
        audit: async () => {},
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(500);
  });

  it('refuses a draft or an ended bonus', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    expect((await recount(id, 100_000)).status).toBe(409);
    await activate(id, 100_000);
    await call(route.end, 'POST', { query: { id } });
    expect((await recount(id, 100_000)).status).toBe(409);
  });

  it('stays within the platform safety ceiling', async () => {
    const { id } = await collapsedBonus();
    await AdminSettings.create({ settingName: 'gearPromotionMaxPool', settingValue: '2000' });
    const refused = await recount(id, 2_500);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('This bonus could spend 2,500; the platform limit is 2,000.');
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(500);
  });

  it('never sets the cap below what was granted', async () => {
    const { id } = await collapsedBonus();
    await GearPromotion.updateOne({ _id: id }, { $set: { 'granted.credits': 3_000, 'granted.claims': 6 } });
    expect((await recount(id, 3_000)).status).toBe(200);
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(3_000);
  });

  it('leaves the cap as it was when the strict audit fails', async () => {
    const { id } = await collapsedBonus();
    mocks.audit.mockRejectedValueOnce(new Error('audit store down'));
    await expect(recount(id, 2_500)).rejects.toThrow('audit store down');
    expect((await GearPromotion.findById(id).lean())?.pool?.maxCredits).toBe(500);
  });
});

describe('per-person ceiling', () => {
  it('sets, clears and refuses a ceiling below the largest bonus', async () => {
    const campaign = await seedCampaign();
    await createDraft(campaign);
    const query = { channel: 'email', id: campaign.id };

    const below = await call(route.ceiling, 'PUT', { query, body: { perPersonMaxCredits: 400 } });
    expect(below.status).toBe(400);
    expect(below.body.error).toBe('Must be at least the largest bonus (500 credits).');

    expect(
      (await call(route.ceiling, 'PUT', { query, body: { perPersonMaxCredits: 800 } })).body.perPersonMaxCredits
    ).toBe(800);
    expect((await call(route.ceiling, 'GET', { query })).body.perPersonMaxCredits).toBe(800);
    expect((await list(campaign)).summary.perPersonMaxCredits).toBe(800);
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'settings.gear_promotion_campaign.updated',
        changes: [{ field: 'perPersonMaxCredits', before: null, after: 800 }],
      })
    );

    expect(
      (await call(route.ceiling, 'PUT', { query, body: { perPersonMaxCredits: null } })).body.perPersonMaxCredits
    ).toBeNull();
    expect((await GearPromotionCampaign.findOne().lean())?.perPersonMaxCredits).toBeNull();
  });

  it('refuses a bonus no one could earn under the ceiling', async () => {
    const campaign = await seedCampaign();
    await call(route.ceiling, 'PUT', {
      query: { channel: 'email', id: campaign.id },
      body: { perPersonMaxCredits: 300 },
    });
    const response = await call(route.list, 'POST', { body: draftBody(campaign) });
    expect(response.status).toBe(400);
    expect(response.body.field).toBe('reward.amount');
  });
});

describe('state transitions', () => {
  it('runs draft -> active -> paused -> active -> ended, auditing each step', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    expect((await activate(id, 100_000)).body.status).toBe('active');
    expect((await call(route.pause, 'POST', { query: { id } })).body.status).toBe('paused');
    expect((await call(route.resume, 'POST', { query: { id } })).body.status).toBe('active');
    expect((await call(route.end, 'POST', { query: { id } })).body.status).toBe('ended');

    expect(mocks.audit.mock.calls.map(([, entry]) => entry.action)).toEqual([
      'settings.gear_promotion.created',
      'settings.gear_promotion.activated',
      'settings.gear_promotion.paused',
      'settings.gear_promotion.resumed',
      'settings.gear_promotion.ended',
    ]);
    const activated = mocks.audit.mock.calls[1][1];
    expect(activated.changes).toEqual(expect.arrayContaining([{ field: 'status', before: 'draft', after: 'active' }]));
    expect((await GearPromotion.findById(id).lean())?.activatedBy).toBe('admin-1');
  });

  it('refuses transitions the status does not allow', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    expect((await call(route.pause, 'POST', { query: { id } })).status).toBe(409);
    expect((await call(route.end, 'POST', { query: { id } })).status).toBe(409);
    await activate(id, 100_000);
    expect((await activate(id, 100_000)).status).toBe(409);
    expect((await call(route.resume, 'POST', { query: { id } })).status).toBe(409);
    expect((await call(route.item, 'DELETE', { query: { id } })).status).toBe(409);
    await call(route.end, 'POST', { query: { id } });
    expect((await call(route.resume, 'POST', { query: { id } })).status).toBe(409);
    expect((await call(route.item, 'PATCH', { query: { id }, body: { title: 'x' } })).status).toBe(409);
  });

  it('refuses an edit when a claim granted between its read and its write', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    await activate(id, 100_000);
    // The edit reads the bonus with no claims yet; six claims commit before it writes first N = 5.
    const readSpy = vi.spyOn(gearPromotionRepository, 'findById').mockImplementationOnce(async promotionId => {
      const stale = await GearPromotion.findById(promotionId).lean();
      await GearPromotion.updateOne({ _id: id }, { $set: { 'granted.credits': 3_000, 'granted.claims': 6 } });
      return stale;
    });

    let raced: Awaited<ReturnType<typeof call>>;
    try {
      raced = await call(route.item, 'PATCH', { query: { id }, body: { firstN: 5 } });
    } finally {
      readSpy.mockRestore();
    }

    expect(raced.status).toBe(409);
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({ maxClaims: null, maxCredits: 100_000 });
    // Re-read, the same edit is checked against the claims that landed.
    const retried = await call(route.item, 'PATCH', { query: { id }, body: { firstN: 5 } });
    expect(retried).toMatchObject({ status: 400, body: { field: 'firstN' } });
  });

  it('removes a draft and audits it', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    expect((await call(route.item, 'DELETE', { query: { id } })).status).toBe(204);
    expect(await GearPromotion.countDocuments()).toBe(0);
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'settings.gear_promotion.removed' })
    );
  });

  it('refuses an activation when the draft was edited after its max spend was checked', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    const realFindById = gearPromotionRepository.findById.bind(gearPromotionRepository);
    const findSpy = vi.spyOn(gearPromotionRepository, 'findById').mockImplementationOnce(async promotionId => {
      const checked = await realFindById(promotionId);
      const edited = await call(route.item, 'PATCH', {
        query: { id },
        body: { reward: { kind: 'credits', amount: 900 } },
        as: MANAGER,
      });
      expect(edited.status).toBe(200);
      return checked;
    });

    try {
      expect((await activate(id, 200 * 500)).status).toBe(409);
    } finally {
      findSpy.mockRestore();
    }
    expect(await GearPromotion.findById(id).lean()).toMatchObject({ status: 'draft', reward: { amount: 900 } });
  });

  it('refuses a running edit checked against a cap or claim count that moved since', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { firstN: 10 });
    await activate(id, 5_000);
    const stale = await gearPromotionRepository.findById(id);
    const editWithStaleRead = async (body: Record<string, unknown>, moved: Record<string, unknown>) => {
      await GearPromotion.updateOne({ _id: id }, { $set: moved });
      const findSpy = vi.spyOn(gearPromotionRepository, 'findById').mockResolvedValueOnce(stale);
      try {
        return await call(route.item, 'PATCH', { query: { id }, body, as: MANAGER });
      } finally {
        findSpy.mockRestore();
      }
    };

    // Lowered to 5 since the read: restoring 10 would raise the live cap without email:send.
    const raise = await editWithStaleRead({ firstN: 10 }, { 'pool.maxClaims': 5, 'pool.maxCredits': 2_500 });
    expect(raise.status).toBe(409);
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({ maxClaims: 5, maxCredits: 2_500 });

    // Eight claims landed since the read: first N 7 would sit below them.
    const below = await editWithStaleRead(
      { firstN: 7 },
      { 'pool.maxClaims': 10, 'pool.maxCredits': 5_000, 'granted.claims': 8, 'granted.credits': 4_000 }
    );
    expect(below.status).toBe(409);
    expect((await GearPromotion.findById(id).lean())?.pool?.maxClaims).toBe(10);
  });

  it('locks action and amount on a running bonus but lets Ends extend and first N rise', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { firstN: 10 });
    await activate(id, 5_000);
    await GearPromotion.updateOne({ _id: id }, { $set: { 'granted.claims': 6, 'granted.credits': 3_000 } });

    const locked = await call(route.item, 'PATCH', {
      query: { id },
      body: { reward: { kind: 'credits', amount: 600 } },
    });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ errorCode: 'gear_promotion_field_locked', fields: ['reward'] });
    expect(
      (
        await call(route.item, 'PATCH', {
          query: { id },
          body: { trigger: { kind: 'action', action: VOICE, params: {} } },
        })
      ).status
    ).toBe(409);

    const current = await GearPromotion.findById(id).lean();
    const earlier = new Date(current!.endsAt.getTime() - DAY_MS).toISOString();
    expect((await call(route.item, 'PATCH', { query: { id }, body: { endsAt: earlier } })).body.field).toBe('endsAt');
    const later = new Date(current!.endsAt.getTime() + DAY_MS).toISOString();
    expect((await call(route.item, 'PATCH', { query: { id }, body: { endsAt: later } })).status).toBe(200);

    const tooLow = await call(route.item, 'PATCH', { query: { id }, body: { firstN: 5 } });
    expect(tooLow.status).toBe(400);
    expect(tooLow.body.error).toBe("Can't be lower than the 6 people who already claimed it.");
    // Raising the cap commits more than was confirmed, so email:manage alone cannot.
    const managerRaise = await call(route.item, 'PATCH', { query: { id }, body: { firstN: 20 }, as: MANAGER });
    expect(managerRaise.status).toBe(403);
    expect(managerRaise.body.required_any_of).toEqual(['settings:manage', 'email:send']);
    const desktopRaise = await call(route.item, 'PATCH', { query: { id }, body: { firstN: 20 }, as: DESKTOP });
    expect(desktopRaise).toMatchObject({ status: 403, body: { errorCode: HUMAN_ACTIVATION_REQUIRED } });
    expect((await GearPromotion.findById(id).lean())?.pool?.maxClaims).toBe(10);
    const raised = await call(route.item, 'PATCH', { query: { id }, body: { firstN: 20 } });
    expect(raised.body.maxSpend).toBe(20 * 500);
    expect((await GearPromotion.findById(id).lean())?.pool?.confirmedMaxCredits).toBe(20 * 500);
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'settings.gear_promotion.max_spend_raised',
        changes: expect.arrayContaining([{ field: 'firstN', before: 10, after: 20 }]),
      })
    );
  });

  it('defaults the claim period to 7 days after Ends and lets a running bonus change it within 0-60', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    const bonusOf = async () =>
      (await list(campaign)).bonuses.find(entry => entry.id === id) as unknown as {
        endsAt: string;
        claimGraceDays: number;
        claimBy: string;
      };
    const created = await bonusOf();
    expect(created.claimGraceDays).toBe(7);
    expect(new Date(created.claimBy).getTime()).toBe(new Date(created.endsAt).getTime() + 7 * DAY_MS);

    await activate(id, 100_000);
    expect((await call(route.item, 'PATCH', { query: { id }, body: { claimGraceDays: 14 } })).status).toBe(200);
    expect((await bonusOf()).claimGraceDays).toBe(14);
    expect((await call(route.item, 'PATCH', { query: { id }, body: { claimGraceDays: 61 } })).status).toBe(400);

    // Shortening it on a running bonus would take the claim from readers who already qualified.
    const shorter = await call(route.item, 'PATCH', { query: { id }, body: { claimGraceDays: 3 } });
    expect(shorter.status).toBe(400);
    expect(shorter.body.field).toBe('claimGraceDays');
    expect((await bonusOf()).claimGraceDays).toBe(14);
    // A later Ends keeps the claim-by where it was, so the period can shrink by the same amount.
    const { endsAt } = await bonusOf();
    const laterEnds = new Date(new Date(endsAt).getTime() + 7 * DAY_MS).toISOString();
    const moved = await call(route.item, 'PATCH', { query: { id }, body: { endsAt: laterEnds, claimGraceDays: 7 } });
    expect(moved.status).toBe(200);
  });

  it('defaults the time zone to Central, edits it only in draft, and reads a bonus saved without one as Central', async () => {
    const campaign = await seedCampaign();
    const zoneOf = async (id: string) =>
      (await list(campaign)).bonuses.find(entry => entry.id === id) as unknown as { timeZone: string; endsAt: string };

    const defaulted = await createDraft(campaign);
    expect((await zoneOf(defaulted.id)).timeZone).toBe('America/Chicago');
    expect((await GearPromotion.findById(defaulted.id).lean())?.timeZone).toBe('America/Chicago');

    const eastern = await createDraft(campaign, { timeZone: 'America/New_York' });
    expect((await zoneOf(eastern.id)).timeZone).toBe('America/New_York');
    const moved = await call(route.item, 'PATCH', { query: { id: eastern.id }, body: { timeZone: 'Asia/Manila' } });
    expect(moved.status).toBe(200);
    expect((await zoneOf(eastern.id)).timeZone).toBe('Asia/Manila');
    const invalid = await call(route.item, 'PATCH', { query: { id: eastern.id }, body: { timeZone: 'Mars/Base' } });
    expect(invalid.status).toBe(400);
    expect(invalid.body.field).toBe('timeZone');

    await activate(eastern.id, 100_000);
    const locked = await call(route.item, 'PATCH', {
      query: { id: eastern.id },
      body: { timeZone: 'America/Chicago' },
    });
    expect(locked.status).toBe(409);
    expect(locked.body).toMatchObject({ errorCode: 'gear_promotion_field_locked', fields: ['timeZone'] });
    expect((await zoneOf(eastern.id)).timeZone).toBe('Asia/Manila');

    const before = await zoneOf(defaulted.id);
    await GearPromotion.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(defaulted.id) },
      { $unset: { timeZone: '' } }
    );
    const legacy = await zoneOf(defaulted.id);
    expect(legacy.timeZone).toBe('America/Chicago');
    expect(legacy.endsAt).toBe(before.endsAt);
  });

  it('writes the raise and its strict audit together, so a failed audit leaves the cap as it was', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { firstN: 10 });
    await activate(id, 5_000);

    mocks.audit.mockRejectedValueOnce(new Error('audit store down'));
    await expect(call(route.item, 'PATCH', { query: { id }, body: { firstN: 20 } })).rejects.toThrow(
      'audit store down'
    );
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({ maxClaims: 10, maxCredits: 5_000 });

    // A lower first N spends no more than was confirmed: an ordinary best-effort edit.
    expect((await call(route.item, 'PATCH', { query: { id }, body: { firstN: 8 } })).status).toBe(200);
    expect((await GearPromotion.findById(id).lean())?.pool).toMatchObject({
      maxCredits: 4_000,
      confirmedMaxCredits: 4_000,
    });
    expect(mocks.audit).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'settings.gear_promotion.updated' })
    );
  });

  it('locks the claim window once claim-by has passed', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign);
    await activate(id, 100_000);
    await GearPromotion.updateOne(
      { _id: id },
      { $set: { endsAt: new Date(Date.now() - 3 * DAY_MS), claimGraceDays: 1 } }
    );

    const grace = await call(route.item, 'PATCH', { query: { id }, body: { claimGraceDays: 30 } });
    expect(grace.status).toBe(400);
    expect(grace.body.field).toBe('claimGraceDays');
    const ends = await call(route.item, 'PATCH', {
      query: { id },
      body: { endsAt: new Date(Date.now() + DAY_MS).toISOString() },
    });
    expect(ends.status).toBe(400);
    expect(ends.body.field).toBe('endsAt');
    expect((await call(route.item, 'PATCH', { query: { id }, body: { title: 'Renamed' } })).status).toBe(200);
  });

  it('keeps a draft key and the draft itself once the campaign has delivered its links', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { key: 'voice-sent' });
    await EmailSendAttempt.create({
      jobId: campaign.id,
      recipientId: randomUUID(),
      recipientType: 'user',
      recipientEmail: `${randomUUID()}@example.com`,
      trackingToken: randomUUID(),
      status: 'delivered',
    });

    const renamed = await call(route.item, 'PATCH', { query: { id }, body: { key: 'voice-other' } });
    expect(renamed.status).toBe(409);
    expect(renamed.body).toMatchObject({ errorCode: 'gear_promotion_field_locked', fields: ['key'] });
    expect((await call(route.item, 'DELETE', { query: { id } })).status).toBe(409);
    expect((await GearPromotion.findById(id).lean())?.key).toBe('voice-sent');
  });

  it('counts the audience estimate mid-send, and distinct delivered users once the send finished', async () => {
    mocks.audience = 10;
    const campaign = await seedCampaign();
    await EmailJob.updateOne({ _id: campaign.id }, { $set: { status: 'processing' } });
    const userId = randomUUID();
    const attempt = () => ({
      jobId: campaign.id,
      recipientId: userId,
      recipientType: 'user',
      recipientEmail: `${randomUUID()}@example.com`,
      trackingToken: randomUUID(),
      status: 'delivered',
    });
    // One person delivered twice (a re-run), out of an audience of 10 still being sent to.
    await EmailSendAttempt.insertMany([attempt(), attempt()]);
    const { id } = await createDraft(campaign);
    expect((await activate(id, 500)).body.maxSpend).toBe(5_000);
    expect((await activate(id, 5_000)).status).toBe(200);

    await EmailJob.updateOne({ _id: campaign.id }, { $set: { status: 'completed' } });
    const second = await createDraft(campaign, { key: 'voice-after' });
    expect((await GearPromotion.findById(second.id).lean())?.pool).toMatchObject({ recipients: 1, maxCredits: 500 });
  });

  it('refuses raising a running bonus over the safety ceiling', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { firstN: 10 });
    await activate(id, 5_000);
    await AdminSettings.create({ settingName: 'gearPromotionMaxPool', settingValue: '8000' });

    const refused = await call(route.item, 'PATCH', { query: { id }, body: { firstN: 20 } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('This bonus could spend 10,000; the platform limit is 8,000.');
    expect((await GearPromotion.findById(id).lean())?.pool?.maxClaims).toBe(10);
  });

  it('reports clicks on a bonus link and a fully claimed bonus', async () => {
    const campaign = await seedCampaign();
    const { id } = await createDraft(campaign, { firstN: 2 });
    await activate(id, 1_000);
    await EmailSendAttempt.create({
      jobId: campaign.id,
      recipientId: randomUUID(),
      recipientType: 'user',
      recipientEmail: 'clicker@example.com',
      trackingToken: randomUUID(),
      status: 'clicked',
      clickedLinks: [
        'https://app.example.com/gears?gear=voice-dec18',
        'https://app.example.com/gears?gear=voice-dec18-2',
      ],
    });
    await GearPromotion.updateOne({ _id: id }, { $set: { 'granted.claims': 2, 'granted.credits': 1_000 } });
    const [bonus] = (await list(campaign)).bonuses;
    expect(bonus.stats).toMatchObject({
      clicks: 1,
      claims: 2,
      paidCredits: 1_000,
      maxSpend: 1_000,
      fullyClaimed: true,
    });
  });
});

describe('bonuses across campaigns', () => {
  type Row = {
    key: string;
    campaignRef: { id: string };
    campaignName: string | null;
    status: string;
    firstN: number | null;
    claims: number;
    paidCredits: number;
    maxSpend: number;
    fullyClaimed: boolean;
  };
  const listChannel = async (as: Caller = SENDER) => {
    const response = await call(route.channel, 'GET', { query: { channel: 'email' }, as });
    return { status: response.status, rows: (response.body.promotions ?? []) as Row[] };
  };

  it('lists every bonus on the channel, newest window first, one row per bonus', async () => {
    const older = await seedCampaign();
    const newer = await seedCampaign();
    await EmailJob.updateOne({ _id: newer.id }, { $set: { name: 'Holiday update' } });
    const early = await createDraft(older, { startsAt: new Date(Date.now() - 3 * DAY_MS).toISOString() });
    const capped = await createDraft(newer, { firstN: 2 });
    await createDraft(newer, { startsAt: new Date(Date.now() + DAY_MS).toISOString() });
    await activate(capped.id, 1_000);
    await GearPromotion.updateOne({ _id: capped.id }, { $set: { 'granted.claims': 2, 'granted.credits': 1_000 } });

    const { status, rows } = await listChannel();
    expect(status).toBe(200);
    expect(rows).toHaveLength(3);
    expect(rows.map(row => row.campaignRef.id)).toEqual([newer.id, newer.id, older.id]);
    expect(rows[2]).toMatchObject({ key: early.key, campaignName: 'Weekly newsletter', status: 'draft' });
    expect(rows[1]).toMatchObject({
      key: capped.key,
      campaignName: 'Holiday update',
      status: 'active',
      firstN: 2,
      claims: 2,
      paidCredits: 1_000,
      maxSpend: 1_000,
      fullyClaimed: true,
    });
  });

  it('keeps a bonus whose campaign was deleted, with no campaign name', async () => {
    const campaign = await seedCampaign();
    await createDraft(campaign);
    await EmailJob.deleteOne({ _id: campaign.id });
    const { rows } = await listChannel();
    expect(rows).toEqual([expect.objectContaining({ campaignName: null })]);
  });

  it('still lists every bonus when one names a campaign id that is not an ObjectId', async () => {
    const campaign = await seedCampaign();
    const kept = await createDraft(campaign);
    const odd = await createDraft(campaign, { startsAt: new Date(Date.now() - 2 * DAY_MS).toISOString() });
    await GearPromotion.updateOne({ _id: odd.id }, { $set: { 'campaignRef.id': 'legacy-campaign' } });

    const { status, rows } = await listChannel();
    expect(status).toBe(200);
    expect(rows).toEqual([
      expect.objectContaining({ key: kept.key, campaignName: 'Weekly newsletter' }),
      expect.objectContaining({ key: odd.key, campaignName: null }),
    ]);
  });

  it('lets a support reader list, and refuses a caller without a campaign permission', async () => {
    expect((await listChannel(READER)).status).toBe(200);
    expect((await listChannel({ permissions: ['users:read'] })).status).toBe(403);
  });
});

describe('{{gearLink}} in the campaign preview', () => {
  it('links the first bonus, a named bonus, and the Gears page for an unknown key', async () => {
    const campaign = await seedCampaign();
    await createDraft(campaign);
    await createDraft(campaign, { key: 'image-dec20' });
    const user = await User.create({
      name: 'Reader',
      username: `reader-${randomUUID().slice(0, 8)}`,
      email: 'reader@example.com',
      password: null,
      hasUsablePassword: false,
    });

    const preview = await call(route.preview, 'GET', { query: { id: campaign.id, userId: String(user._id) } });
    expect(preview.status).toBe(200);
    expect(preview.body.subject).toBe('News https://app.example.com/gears?gear=voice-dec18');
    // The preview links straight to the targets and adds no tracking requests.
    const html: string = preview.body.html;
    expect(html).not.toContain('/api/email/track/');
    expect([...html.matchAll(/<a href="([^"]+)"/g)].map(m => m[1].replace(/&amp;/g, '&'))).toEqual([
      'https://app.example.com/gears?gear=voice-dec18',
      'https://app.example.com/gears?gear=image-dec20',
      'https://app.example.com/gears',
    ]);
  });
});
