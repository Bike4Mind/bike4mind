import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { CreditHolderType, ORG_CREDIT_BALANCE_CAP, USER_CREDIT_BALANCE_CAP } from '@bike4mind/common';
import { CreditTransaction, Organization, User } from '@bike4mind/database';
import {
  createMongoReplSet,
  MONGO_TEST_TIMEOUT_MS,
  settleAutoIndexBuilds,
} from '../../database/src/__test__/createMongoServer';
import {
  BALANCE_CAP_CLEANUP_OPERATION,
  BALANCE_CAP_CLEANUP_REASON,
  CSV_HEADER,
  findOverCapAccounts,
  lowerToCap,
  toCsvLine,
  totalsOf,
} from './balanceCapCleanup';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

describe('toCsvLine and totalsOf', () => {
  it('prints only the reported fields and quotes a name that needs it', () => {
    const line = toCsvLine({
      ownerType: CreditHolderType.Organization,
      id: 'org-1',
      label: 'Acme, "Labs"',
      currentCredits: 20_000_000,
      creditsToRemove: 3_330_000,
    });
    expect(CSV_HEADER).toBe('type,id,emailOrName,currentCredits,creditsToRemove');
    expect(line).toBe('Organization,org-1,"Acme, ""Labs""",20000000,3330000');
  });

  it('totals by holder type and ignores accounts with nothing removed', () => {
    expect(
      totalsOf([
        { ownerType: CreditHolderType.User, credits: 10 },
        { ownerType: CreditHolderType.User, credits: 5 },
        { ownerType: CreditHolderType.User, credits: 0 },
        { ownerType: CreditHolderType.Organization, credits: 7 },
      ])
    ).toEqual({ users: 2, organizations: 1, userCredits: 15, organizationCredits: 7 });
  });
});

// Transactions need a replica set; createMongoReplSet is the retrying replica-set form of createMongoServer.
describe('balance cap cleanup on a real replica set', () => {
  let replSet: Awaited<ReturnType<typeof createMongoReplSet>>;

  beforeAll(async () => {
    replSet = await createMongoReplSet();
    await mongoose.connect(replSet.getUri(), { autoIndex: false });
    await settleAutoIndexBuilds(mongoose);
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await replSet?.stop();
  });

  beforeEach(async () => {
    // Created up front: the cleanup's first ledger insert runs inside a transaction.
    await CreditTransaction.createCollection();
  });

  afterEach(async () => {
    await mongoose.connection.dropDatabase();
  });

  // Raw inserts: the cleanup reads only these fields, so the schemas' other required fields are noise here.
  const seedUser = async (email: string, currentCredits: number) =>
    String((await User.collection.insertOne({ email, currentCredits, secretNote: 'never printed' })).insertedId);
  const seedOrg = async (name: string, currentCredits: number) =>
    String((await Organization.collection.insertOne({ name, currentCredits, stripeCustomerId: 'cus_x' })).insertedId);

  const balanceOf = async (model: typeof User | typeof Organization, id: string) =>
    (await model.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }))?.currentCredits;
  const cleanupRows = (ownerId: string) =>
    CreditTransaction.find({ ownerId, reason: BALANCE_CAP_CLEANUP_REASON }).lean();

  it('finds users and organizations over their caps, largest balance first, with only the reported fields', async () => {
    const bigUser = await seedUser('big@example.com', 9_000_000_000);
    const overUser = await seedUser('over@example.com', USER_CREDIT_BALANCE_CAP + 1);
    await seedUser('atcap@example.com', USER_CREDIT_BALANCE_CAP);
    await seedUser('small@example.com', 500);
    const overOrg = await seedOrg('Over Org', ORG_CREDIT_BALANCE_CAP + 1_000);
    await seedOrg('At Cap Org', ORG_CREDIT_BALANCE_CAP);

    const accounts = await findOverCapAccounts();

    expect(accounts).toEqual([
      {
        ownerType: CreditHolderType.User,
        id: bigUser,
        label: 'big@example.com',
        currentCredits: 9_000_000_000,
        creditsToRemove: 9_000_000_000 - USER_CREDIT_BALANCE_CAP,
      },
      {
        ownerType: CreditHolderType.Organization,
        id: overOrg,
        label: 'Over Org',
        currentCredits: ORG_CREDIT_BALANCE_CAP + 1_000,
        creditsToRemove: 1_000,
      },
      {
        ownerType: CreditHolderType.User,
        id: overUser,
        label: 'over@example.com',
        currentCredits: USER_CREDIT_BALANCE_CAP + 1,
        creditsToRemove: 1,
      },
    ]);
  });

  it('lowers each account to its cap with one ledger deduction recording the balance before and after', async () => {
    const userId = await seedUser('big@example.com', 2_000_000);
    const orgId = await seedOrg('Over Org', 20_000_000);

    const outcomes = [];
    for (const account of await findOverCapAccounts()) outcomes.push(await lowerToCap(account));

    expect(outcomes.map(({ id, status, creditsRemoved }) => ({ id, status, creditsRemoved }))).toEqual([
      { id: orgId, status: 'lowered', creditsRemoved: 20_000_000 - ORG_CREDIT_BALANCE_CAP },
      { id: userId, status: 'lowered', creditsRemoved: 2_000_000 - USER_CREDIT_BALANCE_CAP },
    ]);
    expect(await balanceOf(User, userId)).toBe(USER_CREDIT_BALANCE_CAP);
    expect(await balanceOf(Organization, orgId)).toBe(ORG_CREDIT_BALANCE_CAP);

    const [userRow] = await cleanupRows(userId);
    expect(userRow).toMatchObject({
      type: 'generic_deduct',
      ownerType: CreditHolderType.User,
      credits: -(2_000_000 - USER_CREDIT_BALANCE_CAP),
      reason: BALANCE_CAP_CLEANUP_REASON,
      metadata: {
        operation: BALANCE_CAP_CLEANUP_OPERATION,
        balanceBefore: 2_000_000,
        balanceAfter: USER_CREDIT_BALANCE_CAP,
        cap: USER_CREDIT_BALANCE_CAP,
      },
    });
    const [orgRow] = await cleanupRows(orgId);
    expect(orgRow).toMatchObject({
      ownerType: CreditHolderType.Organization,
      credits: -(20_000_000 - ORG_CREDIT_BALANCE_CAP),
      metadata: { balanceBefore: 20_000_000, balanceAfter: ORG_CREDIT_BALANCE_CAP, cap: ORG_CREDIT_BALANCE_CAP },
    });
  });

  it('changes nothing on a rerun, including for an account listed by a stale dry run', async () => {
    const userId = await seedUser('big@example.com', 2_000_000);
    const [stale] = await findOverCapAccounts();
    await lowerToCap(stale);

    expect(await findOverCapAccounts()).toEqual([]);
    expect(await lowerToCap(stale)).toMatchObject({ status: 'already_cleaned', creditsRemoved: 0 });
    expect(await cleanupRows(userId)).toHaveLength(1);
    expect(await balanceOf(User, userId)).toBe(USER_CREDIT_BALANCE_CAP);
  });

  it('never lowers an account twice, so credits bought after a run are kept', async () => {
    const userId = await seedUser('big@example.com', 2_000_000);
    const [listed] = await findOverCapAccounts();
    await lowerToCap(listed);
    // A purchase lands past the cap by design.
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $inc: { currentCredits: 500_000 } }
    );

    const [relisted] = await findOverCapAccounts();
    expect(await lowerToCap(relisted)).toMatchObject({ status: 'already_cleaned', creditsRemoved: 0 });
    expect(await balanceOf(User, userId)).toBe(USER_CREDIT_BALANCE_CAP + 500_000);
    expect(await cleanupRows(userId)).toHaveLength(1);
  });

  it('removes what is over the cap at apply time, not what the dry run read', async () => {
    const userId = await seedUser('big@example.com', 2_000_000);
    const [listed] = await findOverCapAccounts();
    // Usage since the dry run took the balance down, but not under the cap.
    await User.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(userId) },
      { $set: { currentCredits: 1_700_000 } }
    );

    const outcome = await lowerToCap(listed);

    expect(outcome).toMatchObject({ status: 'lowered', creditsRemoved: 1_700_000 - USER_CREDIT_BALANCE_CAP });
    const [row] = await cleanupRows(userId);
    expect(row).toMatchObject({
      credits: -(1_700_000 - USER_CREDIT_BALANCE_CAP),
      metadata: { balanceBefore: 1_700_000 },
    });
  });

  it('leaves an account spent under the cap since the dry run alone', async () => {
    const userId = await seedUser('big@example.com', 2_000_000);
    const [listed] = await findOverCapAccounts();
    await User.collection.updateOne({ _id: new mongoose.Types.ObjectId(userId) }, { $set: { currentCredits: 1_000 } });

    expect(await lowerToCap(listed)).toMatchObject({ status: 'not_over_cap', creditsRemoved: 0 });
    expect(await balanceOf(User, userId)).toBe(1_000);
    expect(await cleanupRows(userId)).toHaveLength(0);
  });

  it('writes one deduction when two runs race on the same account', async () => {
    const userId = await seedUser('big@example.com', 2_000_000);
    const [listed] = await findOverCapAccounts();

    const outcomes = await Promise.all([lowerToCap(listed), lowerToCap(listed)]);

    expect(outcomes.filter(outcome => outcome.status === 'lowered')).toHaveLength(1);
    expect(await cleanupRows(userId)).toHaveLength(1);
    expect(await balanceOf(User, userId)).toBe(USER_CREDIT_BALANCE_CAP);
  });
});
