import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import type { IAdminSettingsRepository } from '@bike4mind/common';
import { AdminAuditLogModel, SignupDomainReviewModel, User, mongoose } from '@bike4mind/database';
import { signupDomainReviewRepository } from '@bike4mind/database/models/auth/SignupProtectionModel';
import { userService } from '@bike4mind/services';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { MIN_ABUSE_SUSPENSIONS_TO_REFUSE } from './domainsRefusingSignups';
import { signupProtection } from './signupProtection';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
vi.mock('sst', () => ({ Resource: { App: { stage: 'test' } } }));
vi.mock('../integrations/slack/slack', () => ({ postMessageToSlackWithOutcome: vi.fn() }));
vi.mock('../utils/cloudwatch', () => ({ emitMetrics: vi.fn() }));

const DOMAIN = 'held-co.test';
let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});
beforeEach(async () => {
  await Promise.all([User, AdminAuditLogModel, SignupDomainReviewModel].map(model => model.collection.deleteMany({})));
});

const hold = (fields: Record<string, unknown>, domain = DOMAIN) =>
  SignupDomainReviewModel.collection.insertOne({
    domain,
    status: 'blocked',
    reason: 'pattern',
    triggeredAt: new Date(),
    cohortUserIds: [],
    sampleEmails: [],
    signupCount: 5,
    ...fields,
  } as never);
const automated = { autoDecision: { policy: 'disposable-aggregate-rule', decidedAt: new Date() } };

const suspend = async (count: number, category: string | undefined, audit?: Record<string, unknown>) => {
  for (let index = 0; index < count; index++) {
    const _id = new mongoose.Types.ObjectId();
    await User.collection.insertOne({
      _id,
      username: `u-${_id}`,
      email: `u-${_id}@s${index}.${DOMAIN}`,
      isBanned: true,
      suspensionReasonCategory: category,
    } as never);
    if (audit) {
      await AdminAuditLogModel.collection.insertOne({
        target: { kind: 'user', id: String(_id) },
        actor: { kind: 'user', id: 'admin-1' },
        occurredAt: new Date(),
        ...audit,
      } as never);
    }
  }
};

const adminSettings = { findBySettingName: async () => null } as unknown as IAdminSettingsRepository;
const refuses = (email = `new@${DOMAIN}`) =>
  userService.shouldBlockDisposableEmail(email, { adminSettings, signupProtection });

describe('signup on a domain with a hold', () => {
  it('is refused once an admin confirms, with nobody suspended, and allowed again after a release', async () => {
    await hold({ status: 'held_pending_review' });
    expect(await refuses()).toBe(false);
    await signupDomainReviewRepository.decideAsAdmin(DOMAIN, 'blocked', 'admin-1', new Date());
    expect(await refuses()).toBe(true);
    expect(await refuses(`new@sub.${DOMAIN}`)).toBe(true);
    await signupDomainReviewRepository.decideAsAdmin(DOMAIN, 'released', 'admin-1', new Date());
    expect(await refuses()).toBe(false);
  });

  it('is refused on an automated hold only from the third account suspended for abuse', async () => {
    expect(MIN_ABUSE_SUSPENSIONS_TO_REFUSE).toBe(3);
    await hold(automated);
    expect(await refuses()).toBe(false);
    await suspend(2, 'multiple_accounts');
    expect(await refuses()).toBe(false);
    await suspend(1, 'automated_misuse');
    expect(await refuses()).toBe(true);
  });

  it('is allowed again when an automated hold past the threshold is released', async () => {
    await hold(automated);
    await suspend(3, 'multiple_accounts');
    expect(await refuses()).toBe(true);
    await signupDomainReviewRepository.decideAsAdmin(DOMAIN, 'released', 'admin-1', new Date());
    expect(await refuses()).toBe(false);
  });

  it('counts a suspension whose audit entry is an abuse response, and no other uncategorized one', async () => {
    await hold(automated);
    await suspend(4, undefined, { action: 'user.suspended', reason: 'Requested by the account owner' });
    expect(await refuses()).toBe(false);
    await suspend(3, undefined, { action: 'user.bulk.contained' });
    expect(await refuses()).toBe(true);
  });

  it('is never refused on a public mail provider', async () => {
    await hold({ reviewedBy: 'admin-1' }, 'gmail.com');
    expect(await refuses('new@gmail.com')).toBe(false);
  });
});
