import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userService } from '@bike4mind/services';
import {
  CreditBalanceCapExceededError,
  newSignupGrant,
  PENDING_FREE_CREDITS_TAG,
  USER_CREDIT_BALANCE_CAP,
} from '@bike4mind/common';
import type { SignupGrantBudgetAlert, SignupProtection } from '@bike4mind/common';
import {
  mongoose,
  User,
  userRepository,
  creditTransactionRepository,
  CreditTransaction,
  Quest,
  signupGrantBudgetRepository,
  signupGrantReleaseRepository,
  SignupGrantBudgetDayModel,
  Invite,
  Organization,
  AdminSettings,
} from '@bike4mind/database';
import {
  createMongoReplSet,
  settleAutoIndexBuilds,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../packages/database/src/__test__/createMongoServer';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let server: Awaited<ReturnType<typeof createMongoReplSet>>;
const UNCAPPED = '1000000000';
const config: Record<string, string> = {
  signupGrantInitialCredits: '12',
  signupGrantDripCap: '28',
  signupGrantSignupPoolDaily: UNCAPPED,
  signupGrantTricklePoolDaily: UNCAPPED,
};
const adminSettings = {
  findBySettingName: async (key: string) => (key in config ? { settingValue: config[key] } : null),
  findBySettingNames: async (keys: string[]) =>
    keys.filter(key => key in config).map(key => ({ settingName: key, settingValue: config[key] })),
} as unknown as Parameters<typeof newSignupGrant>[0] & { findBySettingNames: (keys: string[]) => Promise<unknown[]> };
let clock = new Date();
const notify = vi.fn<(alert: SignupGrantBudgetAlert) => Promise<void>>().mockResolvedValue();
const signupProtection: SignupProtection = {
  repository: {
    findReview: async () => null,
    observe: async () => {},
    recent: async () => [],
    createHold: async () => false,
    isOrganizationDomain: async () => false,
  },
  grantBudget: { repository: signupGrantBudgetRepository, notify, now: () => clock },
};
const adapters = {
  db: { users: userRepository, creditTransactions: creditTransactionRepository, adminSettings, signupProtection },
  reason: 'synthetic signup',
  validators: { activity: async () => true, org_invite: async () => true, card_verified: async () => true },
};

beforeAll(async () => {
  server = await createMongoReplSet();
  mongoose.set('transactionAsyncLocalStorage', true);
  await mongoose.connect(server.getUri(), { autoIndex: false });
  await settleAutoIndexBuilds(mongoose);
  await User.createCollection();
  await CreditTransaction.createCollection();
  await Quest.createCollection();
  await Invite.createCollection();
  await Organization.createCollection();
  await AdminSettings.createCollection();
  await SignupGrantBudgetDayModel.createCollection();
  await CreditTransaction.collection.createIndex({ transactionId: 1 }, { unique: true, sparse: true });
  await User.collection.createIndex(
    { freeCreditClaimEmail: 1 },
    { unique: true, partialFilterExpression: { freeCreditClaimEmail: { $type: 'string' } } }
  );
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
beforeEach(async () => {
  vi.restoreAllMocks();
  await User.collection.deleteMany({});
  await CreditTransaction.collection.deleteMany({});
  await Quest.collection.deleteMany({});
  await Invite.collection.deleteMany({});
  await Organization.collection.deleteMany({});
  await AdminSettings.collection.deleteMany({});
  await SignupGrantBudgetDayModel.deleteMany({});
  config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = UNCAPPED;
  notify.mockClear();
  clock = new Date();
});

async function createUser(enrolled = true, n = 0) {
  return User.create({
    username: `synthetic-user-${n}`,
    name: 'Synthetic User',
    email: `user${n}@example.test`,
    emailVerified: true,
    ...(enrolled ? { signupGrant: await newSignupGrant(adminSettings) } : {}),
  });
}

const txRepo = creditTransactionRepository;

const heldAdapters = {
  grant: { db: adapters.db, reason: 'synthetic release', logger: { error: vi.fn() } },
  clearPending: (id: string) => userRepository.clearPendingFreeCreditGrant(id),
};
const cron = (maxUsers = 50) =>
  userService.releaseHeldGrantsAgainstBudget(
    {
      ...heldAdapters,
      listHeldIds: async input =>
        (await signupGrantReleaseRepository.listHeld({ ...input, reason: 'budget_exhausted', payableOnly: true })).map(
          r => r.id
        ),
    },
    { maxUsers }
  );
const today = () => clock.toISOString().slice(0, 10);
const spentToday = async () => (await SignupGrantBudgetDayModel.findById(`signup:${today()}`).lean())?.spent ?? 0;
const creditsOf = async (id: string) => (await User.findById(id))?.currentCredits ?? 0;
const ledgerRows = (id: string) => CreditTransaction.countDocuments({ transactionId: `verify-grant:${id}` });

/** Day one: budget for a single grant, so users after the first are held in creation order. */
async function holdUsers(count: number) {
  config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '12';
  clock = new Date('2030-01-01T10:00:00Z');
  const users = [];
  for (let n = 0; n < count; n++) {
    const user = await createUser(true, n);
    await userService.releaseSignupTranche(user.id, adapters);
    users.push(user);
  }
  return users;
}

describe('held signup grant release', () => {
  it('pays held grants oldest first against the new day budget, once across runs', async () => {
    const users = await holdUsers(4);
    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '24';
    expect(await cron()).toMatchObject({ released: 2, creditsPaid: 24, stoppedOnBudget: true });
    expect(await creditsOf(users[1].id)).toBe(12);
    expect(await creditsOf(users[2].id)).toBe(12);
    expect(await creditsOf(users[3].id)).toBe(0);
    expect(await cron()).toMatchObject({ released: 0, stoppedOnBudget: true });
    expect(await ledgerRows(users[1].id)).toBe(1);
    expect((await User.findById(users[3].id))?.signupGrantHeldReason).toBe('budget_exhausted');
  });

  it('holds new signups behind an older backlog until the cron pays the queue oldest first', async () => {
    config.signupGrantSignupPoolDaily = '0';
    clock = new Date('2030-01-01T10:00:00Z');
    const users = [];
    for (let n = 0; n < 3; n++) {
      const user = await createUser(true, n);
      expect(await userService.releaseSignupTranche(user.id, adapters)).toMatchObject({ budgetExhausted: true });
      users.push(user);
    }

    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = '24';
    expect(await cron()).toMatchObject({ released: 2, stoppedOnBudget: true });
    expect([await creditsOf(users[0].id), await creditsOf(users[1].id), await creditsOf(users[2].id)]).toEqual([
      12, 12, 0,
    ]);
    // Room in the pool is not enough: the day-one hold is still waiting, so the newcomer queues behind it.
    config.signupGrantSignupPoolDaily = '1000';
    const late = await createUser(true, 3);
    expect(await userService.releaseSignupTranche(late.id, adapters)).toMatchObject({ withheld: true });
    const queued = await User.findById(late.id);
    expect(queued?.signupGrantHeldReason).toBe('budget_exhausted');
    expect(queued?.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(await spentToday()).toBe(24);

    clock = new Date('2030-01-03T00:00:01Z');
    config.signupGrantSignupPoolDaily = '24';
    expect(await cron()).toMatchObject({ released: 2, creditsPaid: 24 });
    expect(await creditsOf(users[2].id)).toBe(12);
    expect(await creditsOf(late.id)).toBe(12);

    config.signupGrantSignupPoolDaily = '1000';
    const fresh = await createUser(true, 4);
    expect(await userService.releaseSignupTranche(fresh.id, adapters)).toMatchObject({ creditsGranted: 12 });
  });

  it('does not queue new signups behind a blocked or same-day hold', async () => {
    config.signupGrantSignupPoolDaily = '0';
    clock = new Date('2030-01-01T10:00:00Z');
    const stale = await createUser(true, 0);
    await userService.releaseSignupTranche(stale.id, adapters);
    await User.updateOne({ _id: stale.id }, { isBanned: true });

    clock = new Date('2030-01-02T10:00:00Z');
    const sameDay = await createUser(true, 1);
    expect(await userService.releaseSignupTranche(sameDay.id, adapters)).toMatchObject({ budgetExhausted: true });
    config.signupGrantSignupPoolDaily = '1000';
    const next = await createUser(true, 2);
    expect(await userService.releaseSignupTranche(next.id, adapters)).toMatchObject({ creditsGranted: 12 });
  });

  it('skips banned accounts without stalling the accounts behind them', async () => {
    const users = await holdUsers(3);
    await User.updateOne({ _id: users[1].id }, { isBanned: true });
    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '12';
    expect(await cron()).toMatchObject({ released: 1, scanned: 1 });
    expect(await creditsOf(users[1].id)).toBe(0);
    expect(await creditsOf(users[2].id)).toBe(12);
  });

  it('admin release bypasses the budget, leaves one ledger row after a backfill, and revoke debits once', async () => {
    const users = await holdUsers(2);
    const held = users[1];
    const batches = signupGrantReleaseRepository;
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [held.id, held.id, users[0].id] },
      { ...heldAdapters, batches }
    );
    expect(out.results).toEqual([
      { userId: held.id, outcome: 'released', credits: 12 },
      { userId: users[0].id, outcome: 'not_held', credits: 0 },
    ]);
    expect(await spentToday()).toBe(12);

    const stale = { id: held.id, tags: [PENDING_FREE_CREDITS_TAG], pendingCreditGrant: null };
    await userService.releasePendingFreeCredits(stale, { ...heldAdapters.grant });
    expect(await ledgerRows(held.id)).toBe(1);
    expect(await creditsOf(held.id)).toBe(12);

    const revokeAdapters = { batches, users: userRepository, creditTransactions: txRepo, logger: { error: vi.fn() } };
    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      revokeAdapters
    );
    expect(revoked?.results).toEqual([{ userId: held.id, outcome: 'reversed', credits: 12, heldRestored: true }]);
    expect(await creditsOf(held.id)).toBe(0);
    const again = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      revokeAdapters
    );
    expect(again?.results[0].outcome).toBe('already_reversed');
    expect(await creditsOf(held.id)).toBe(0);
  });

  it('revoke returns the account to the held queue so a later release pays it again', async () => {
    const users = await holdUsers(2);
    const held = users[1];
    const batches = signupGrantReleaseRepository;
    const revokeAdapters = { batches, users: userRepository, creditTransactions: txRepo, logger: { error: vi.fn() } };
    const heldBefore = (await User.findById(held.id))?.toJSON();
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [held.id] },
      { ...heldAdapters, batches }
    );
    expect(await creditsOf(held.id)).toBe(12);
    expect(await signupGrantReleaseRepository.countHeld()).toBe(0);

    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      revokeAdapters
    );

    expect(revoked?.results).toEqual([{ userId: held.id, outcome: 'reversed', credits: 12, heldRestored: true }]);
    const heldAfter = (await User.findById(held.id))?.toJSON();
    expect(heldAfter?.currentCredits).toBe(0);
    expect(heldAfter?.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(heldAfter?.signupGrantHeldReason).toBe('budget_exhausted');
    expect(heldAfter?.signupGrantHeldAt).toEqual(heldBefore?.signupGrantHeldAt);
    expect(heldAfter?.signupGrant).toEqual(heldBefore?.signupGrant);
    expect(await signupGrantReleaseRepository.countHeld()).toBe(1);
    expect(await ledgerRows(held.id)).toBe(0);
    expect(
      await CreditTransaction.countDocuments({ transactionId: `reversed-signup-grant:${held.id}:${out.batchId}` })
    ).toBe(1);

    const again = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [held.id] },
      { ...heldAdapters, batches }
    );
    expect(again.results).toEqual([{ userId: held.id, outcome: 'released', credits: 12 }]);
    expect(await creditsOf(held.id)).toBe(12);
    expect(await ledgerRows(held.id)).toBe(1);
  });

  it('lets the daily cron pay an undone account again, once', async () => {
    const users = await holdUsers(2);
    const held = users[1];
    const batches = signupGrantReleaseRepository;
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [held.id] },
      { ...heldAdapters, batches }
    );
    await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      { batches, users: userRepository, creditTransactions: txRepo, logger: { error: vi.fn() } }
    );
    expect(await creditsOf(held.id)).toBe(0);

    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '24';
    expect(await cron()).toMatchObject({ released: 1, creditsPaid: 12 });
    expect(await creditsOf(held.id)).toBe(12);
    expect(await ledgerRows(held.id)).toBe(1);
    expect(await cron()).toMatchObject({ released: 0 });
    expect(await creditsOf(held.id)).toBe(12);
  });

  it('leaves an account alone when it was granted more credits after the release', async () => {
    const users = await holdUsers(2);
    const held = users[1];
    const batches = signupGrantReleaseRepository;
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [held.id] },
      { ...heldAdapters, batches }
    );
    await User.updateOne({ _id: held.id }, { $inc: { 'signupGrant.creditsReleased': 5, currentCredits: 5 } });

    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      { batches, users: userRepository, creditTransactions: txRepo, logger: { error: vi.fn() } }
    );

    expect(revoked?.results).toEqual([{ userId: held.id, outcome: 'state_changed', credits: 12 }]);
    expect(await creditsOf(held.id)).toBe(17);
    expect(await ledgerRows(held.id)).toBe(1);
  });

  it('refuses to reclaim credits the account already spent', async () => {
    const users = await holdUsers(2);
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [users[1].id] },
      { ...heldAdapters, batches: signupGrantReleaseRepository }
    );
    await User.updateOne({ _id: users[1].id }, { currentCredits: 5 });
    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      {
        batches: signupGrantReleaseRepository,
        users: userRepository,
        creditTransactions: txRepo,
        logger: { error: vi.fn() },
      }
    );
    expect(revoked?.results[0].outcome).toBe('insufficient_balance');
    expect(await creditsOf(users[1].id)).toBe(5);
    expect(
      await userService.revokeHeldGrantRelease(
        { batchId: '0'.repeat(24), actorId: 'a' },
        {
          batches: signupGrantReleaseRepository,
          users: userRepository,
          creditTransactions: txRepo,
          logger: { error: vi.fn() },
        }
      )
    ).toBeNull();
  });

  it('does not let unpayable accounts at the head of the queue starve later held users', async () => {
    const users = await holdUsers(5);
    await User.updateMany({ _id: { $in: [users[1].id, users[2].id] } }, { isBanned: true });
    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '12';
    expect(await cron(1)).toMatchObject({ released: 1, scanned: 1 });
    expect(await creditsOf(users[3].id)).toBe(12);
  });

  it('drops the hold when the inbox grant already went to another account', async () => {
    const users = await holdUsers(2);
    vi.spyOn(userRepository, 'claimFreeCreditGrant').mockResolvedValue(false);
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [users[1].id] },
      { ...heldAdapters, batches: signupGrantReleaseRepository }
    );
    expect(out.results).toEqual([{ userId: users[1].id, outcome: 'released', credits: 0 }]);
    const user = await User.findById(users[1].id);
    expect(user?.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
    expect(user?.signupGrantHeldReason ?? null).toBeNull();
    expect(await creditsOf(users[1].id)).toBe(0);
  });

  it('keeps the hold when an admin release meets a blocked or unverified account', async () => {
    const users = await holdUsers(3);
    await User.updateOne({ _id: users[1].id }, { isBanned: true });
    await User.updateOne({ _id: users[2].id }, { emailVerified: false });
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [users[1].id, users[2].id] },
      { ...heldAdapters, batches: signupGrantReleaseRepository }
    );
    expect(out.results.map(r => r.outcome)).toEqual(['withheld', 'withheld']);
    const held = await User.findById(users[1].id);
    expect(held?.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(held?.signupGrantHeldReason).toBe('budget_exhausted');
  });

  it('records no credits when the grant was already paid, so revoke cannot debit it', async () => {
    const user = await createUser(false, 7);
    expect(await userService.grantFreeCredits(user, adapters)).toMatchObject({ creditsGranted: 12 });
    await User.updateOne(
      { _id: user.id },
      { tags: [PENDING_FREE_CREDITS_TAG], signupGrantHeldReason: 'budget_exhausted' }
    );
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [user.id] },
      { ...heldAdapters, batches: signupGrantReleaseRepository }
    );
    expect(out.results).toEqual([{ userId: user.id, outcome: 'released', credits: 0 }]);
    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      {
        batches: signupGrantReleaseRepository,
        users: userRepository,
        creditTransactions: txRepo,
        logger: { error: vi.fn() },
      }
    );
    expect(revoked?.results).toEqual([]);
    expect(await creditsOf(user.id)).toBe(12);
  });

  it('leaves a balance spent below the released credits untouched', async () => {
    const users = await holdUsers(2);
    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [users[1].id] },
      { ...heldAdapters, batches: signupGrantReleaseRepository }
    );
    await User.updateOne({ _id: users[1].id }, { currentCredits: 5 });
    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      {
        batches: signupGrantReleaseRepository,
        users: userRepository,
        creditTransactions: txRepo,
        logger: { error: vi.fn() },
      }
    );
    expect(revoked?.results[0].outcome).toBe('insufficient_balance');
    expect(await creditsOf(users[1].id)).toBe(5);
  });

  it('lists held grants in creation order with a cursor', async () => {
    const users = await holdUsers(4);
    const page = await signupGrantReleaseRepository.listHeld({ reason: 'budget_exhausted', limit: 2 });
    expect(page.map(r => r.id)).toEqual([users[1].id, users[2].id]);
    const next = await signupGrantReleaseRepository.listHeld({ afterId: page[1].id, limit: 2 });
    expect(next.map(r => r.id)).toEqual([users[3].id]);
  });
});

describe('held signup grant release at the balance cap', () => {
  const ROOM = 5;
  const batches = signupGrantReleaseRepository;
  const nearCap = (id: string) => User.updateOne({ _id: id }, { currentCredits: USER_CREDIT_BALANCE_CAP - ROOM });
  const refusalMessage = `This user's balance is ${(USER_CREDIT_BALANCE_CAP - ROOM).toLocaleString('en-US')}. The maximum is ${USER_CREDIT_BALANCE_CAP.toLocaleString('en-US')}, so you can grant up to ${ROOM}.`;

  it('refuses a single admin release that would pass the cap, leaves it held, and lands once the balance falls', async () => {
    const [, held] = await holdUsers(2);
    await nearCap(held.id);
    const before = (await User.findById(held.id))?.toJSON();

    const refusal = await userService.releaseHeldGrantNow(held.id, heldAdapters).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CreditBalanceCapExceededError);
    expect((refusal as CreditBalanceCapExceededError).message).toBe(refusalMessage);
    expect(refusal).toMatchObject({ ownerId: held.id, requestedCredits: 12, balance: USER_CREDIT_BALANCE_CAP - ROOM });
    const after = (await User.findById(held.id))?.toJSON();
    expect(after).toEqual(before);
    expect(after?.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(after?.signupGrantHeldReason).toBe('budget_exhausted');
    expect(await ledgerRows(held.id)).toBe(0);
    expect(await signupGrantReleaseRepository.countHeld()).toBe(1);
    expect(heldAdapters.grant.logger.error).not.toHaveBeenCalled();

    await User.updateOne({ _id: held.id }, { currentCredits: 100 });
    expect(await userService.releaseHeldGrantNow(held.id, heldAdapters)).toMatchObject({
      outcome: 'released',
      credits: 12,
    });
    expect(await creditsOf(held.id)).toBe(112);
    expect(await ledgerRows(held.id)).toBe(1);
    expect(await signupGrantReleaseRepository.countHeld()).toBe(0);
  });

  it('lands a single admin release that fits exactly in the room left', async () => {
    const [, held] = await holdUsers(2);
    await User.updateOne({ _id: held.id }, { currentCredits: USER_CREDIT_BALANCE_CAP - 12 });

    expect(await userService.releaseHeldGrantNow(held.id, heldAdapters)).toMatchObject({
      outcome: 'released',
      credits: 12,
    });
    expect(await creditsOf(held.id)).toBe(USER_CREDIT_BALANCE_CAP);
    expect(await ledgerRows(held.id)).toBe(1);
  });

  it('refuses one account in a batch with its message, audits it, and still releases the others', async () => {
    const users = await holdUsers(3);
    await nearCap(users[1].id);
    const onCapRefused = vi.fn(async () => {});

    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [users[1].id, users[2].id] },
      { ...heldAdapters, batches, onCapRefused }
    );

    expect(out.results).toEqual([
      { userId: users[1].id, outcome: 'refused', credits: 0, message: refusalMessage },
      { userId: users[2].id, outcome: 'released', credits: 12 },
    ]);
    expect(onCapRefused).toHaveBeenCalledTimes(1);
    expect(onCapRefused).toHaveBeenCalledWith(users[1].id, expect.any(CreditBalanceCapExceededError));
    expect(await creditsOf(users[1].id)).toBe(USER_CREDIT_BALANCE_CAP - ROOM);
    expect(await ledgerRows(users[1].id)).toBe(0);
    const refused = await User.findById(users[1].id);
    expect(refused?.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(refused?.signupGrantHeldReason).toBe('budget_exhausted');
    expect(await creditsOf(users[2].id)).toBe(12);

    const batch = await batches.findBatch(out.batchId);
    expect(batch?.entries.map(({ userId, outcome, message }) => ({ userId, outcome, message }))).toEqual([
      { userId: users[1].id, outcome: 'refused', message: refusalMessage },
      { userId: users[2].id, outcome: 'released', message: undefined },
    ]);
    // A refused entry has nothing to revoke.
    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: out.batchId, actorId: 'admin-1' },
      { batches, users: userRepository, creditTransactions: txRepo, logger: { error: vi.fn() } }
    );
    expect(revoked?.results.map(r => r.userId)).toEqual([users[2].id]);
  });

  it('keeps releasing the batch when recording a refusal throws', async () => {
    const users = await holdUsers(3);
    await nearCap(users[1].id);
    const logger = { error: vi.fn() };

    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [users[1].id, users[2].id] },
      {
        ...heldAdapters,
        grant: { ...heldAdapters.grant, logger },
        batches,
        onCapRefused: async () => {
          throw new Error('audit down');
        },
      }
    );

    expect(out.results.map(r => r.outcome)).toEqual(['refused', 'released']);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('refuses an admin release of a flat (pre-staged) held grant that would pass the cap', async () => {
    const user = await createUser(false, 9);
    await User.updateOne(
      { _id: user.id },
      {
        tags: [PENDING_FREE_CREDITS_TAG],
        signupGrantHeldReason: 'budget_exhausted',
        currentCredits: USER_CREDIT_BALANCE_CAP - ROOM,
      }
    );

    const out = await userService.bulkReleaseHeldGrants(
      { actorId: 'admin-1', userIds: [user.id] },
      { ...heldAdapters, batches }
    );

    expect(out.results).toEqual([{ userId: user.id, outcome: 'refused', credits: 0, message: refusalMessage }]);
    expect(await creditsOf(user.id)).toBe(USER_CREDIT_BALANCE_CAP - ROOM);
    expect(await ledgerRows(user.id)).toBe(0);
    const held = await User.findById(user.id);
    expect(held?.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(held?.signupGrantHeldReason).toBe('budget_exhausted');
  });

  it('reports a release the cap clamped to nothing as capped, and drops its hold', async () => {
    const [, held] = await holdUsers(2);
    await User.updateOne({ _id: held.id }, { currentCredits: USER_CREDIT_BALANCE_CAP });
    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '24';

    expect(await cron()).toMatchObject({ released: 0, capped: 1, creditsPaid: 0, failed: 0 });

    expect(await creditsOf(held.id)).toBe(USER_CREDIT_BALANCE_CAP);
    const user = await User.findById(held.id);
    expect(user?.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
    expect(user?.signupGrantHeldReason ?? null).toBeNull();
  });

  it('revokes a clamped release by debiting only what landed and restoring the grant', async () => {
    const [, held] = await holdUsers(2);
    await nearCap(held.id);
    const before = (await User.findById(held.id))!.toJSON();
    const restore = {
      signupGrant: before.signupGrant ?? null,
      signupGrantHeldReason: before.signupGrantHeldReason ?? null,
      signupGrantHeldAt: before.signupGrantHeldAt ?? null,
      pendingCreditGrant: before.pendingCreditGrant ?? null,
      riskScore: before.riskScore ?? null,
      signupGrantAssessment: before.signupGrantAssessment ?? null,
    };
    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '24';
    expect(await cron()).toMatchObject({ released: 1, creditsPaid: ROOM });
    expect((await User.findById(held.id))?.signupGrant?.creditsReleased).toBe(12);
    const batch = await batches.createBatch({
      actorId: 'admin-1',
      entries: [{ userId: held.id, outcome: 'released', credits: ROOM, clampedFrom: 12, restore }],
    });

    const revoked = await userService.revokeHeldGrantRelease(
      { batchId: batch.id, actorId: 'admin-1' },
      { batches, users: userRepository, creditTransactions: txRepo, logger: { error: vi.fn() } }
    );

    expect(revoked?.results).toEqual([{ userId: held.id, outcome: 'reversed', credits: ROOM, heldRestored: true }]);
    expect(await creditsOf(held.id)).toBe(USER_CREDIT_BALANCE_CAP - ROOM);
    const restored = (await User.findById(held.id))?.toJSON();
    expect(restored?.signupGrant).toEqual(before.signupGrant);
    expect(restored?.tags).toContain(PENDING_FREE_CREDITS_TAG);
    expect(restored?.signupGrantHeldReason).toBe('budget_exhausted');
  });

  it('refuses an admin release of the remaining grant that would pass the cap, and lands it once there is room', async () => {
    const user = await createUser(true, 11);
    await userService.releaseSignupTranche(user.id, adapters);
    await nearCap(user.id);
    const audit = vi.fn(async () => {});
    const release = () =>
      userService.releaseRemainingSignupGrant(user.id, { ...adapters, validators: { admin: async () => true }, audit });
    const before = (await User.findById(user.id))?.toJSON();

    const refusal = await release().catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(CreditBalanceCapExceededError);
    expect((refusal as CreditBalanceCapExceededError).message).toBe(refusalMessage);
    expect((await User.findById(user.id))?.toJSON()).toEqual(before);
    expect(await CreditTransaction.countDocuments({ transactionId: { $regex: `^unlock-grant:${user.id}` } })).toBe(0);
    expect(audit).not.toHaveBeenCalled();

    await User.updateOne({ _id: user.id }, { currentCredits: 0 });
    expect(await release()).toMatchObject({ outcome: 'applied', credits: 28 });
    expect(await creditsOf(user.id)).toBe(28);
  });

  it('still clamps when the daily job releases a held grant', async () => {
    const [, held] = await holdUsers(2);
    await nearCap(held.id);
    clock = new Date('2030-01-02T00:00:01Z');
    config.signupGrantSignupPoolDaily = config.signupGrantTricklePoolDaily = '24';

    expect(await cron()).toMatchObject({ released: 1, creditsPaid: ROOM, failed: 0 });

    expect(await creditsOf(held.id)).toBe(USER_CREDIT_BALANCE_CAP);
    expect(await ledgerRows(held.id)).toBe(1);
    const row = await CreditTransaction.findOne({ transactionId: `verify-grant:${held.id}` }).lean();
    expect(row).toMatchObject({ credits: ROOM, metadata: { capped: true, requestedCredits: 12 } });
    const user = await User.findById(held.id);
    expect(user?.tags).not.toContain(PENDING_FREE_CREDITS_TAG);
    expect(user?.signupGrantHeldReason ?? null).toBeNull();
  });
});
