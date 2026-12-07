import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose, { Schema } from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '@bike4mind/database';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { accountDataSubject, emailOnlyDataSubject, type DataSubject } from './dataSubject';
import { ACCOUNT_EMAIL_COLLATION, accountsHoldingEmailsFilter, resolveAccountDataSubject } from './accountSubject';
import { accountlessSubject, findAccountsWithEmails } from './emailSubjectRequest';
import { SubjectErasureExecutor } from './subjectErasureExecutor';
import { SubjectErasurePlan } from './subjectErasurePlan';
import { SubjectRecordExport } from './subjectRecordExport';
import type { DataHolder, DataHolderRegistry } from './types';

vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));

const ObjectId = Schema.Types.ObjectId;

const Person = mongoose.model('DsIdPerson', new Schema({ email: String }));
const Signup = mongoose.model('DsIdSignup', new Schema({ email: String }));
const Note = mongoose.model('DsIdNote', new Schema({ ownerId: ObjectId, body: String }));
const Thread = mongoose.model('DsIdThread', new Schema({ ownerId: ObjectId, contactEmail: String }));

const registry: DataHolderRegistry = {
  DsIdPerson: { kind: 'subject', references: [] } as unknown as DataHolder,
  DsIdSignup: { kind: 'holder', references: [{ path: 'email', matchBy: 'email', action: 'deleteDocument' }] },
  DsIdNote: { kind: 'holder', references: [{ path: 'ownerId', matchBy: 'userId', action: 'deleteDocument' }] },
  DsIdThread: {
    kind: 'holder',
    references: [
      { path: 'ownerId', matchBy: 'userId', action: 'anonymize' },
      { path: 'contactEmail', matchBy: 'email', action: 'anonymize' },
    ],
  },
};

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

let mongoServer: MongoMemoryServer | undefined;

beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});

afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

const exported = async (subject: DataSubject, model: string) => {
  const exporter = new SubjectRecordExport(subject, registry);
  const ids: string[] = [];
  for await (const record of exporter.records(model)) ids.push(String(record._id));
  return ids;
};

const planned = async (subject: DataSubject) =>
  Object.fromEntries(
    (await new SubjectErasurePlan(subject, registry).collections()).map(({ model, deleted, anonymized }) => [
      model,
      { deleted, anonymized },
    ])
  );

describe('data subject identity', () => {
  it('matches a person without an account by email alone, skipping user id references', async () => {
    const signup = await Signup.create({ email: 'person@example.com' });
    await Signup.create({ email: 'someone@example.com' });
    // Any account id would be wrong here: the subject has none, so a user id reference matches nothing.
    await Note.create({ ownerId: new mongoose.Types.ObjectId() });
    const subject = emailOnlyDataSubject(['person@example.com']);

    expect(await exported(subject, 'DsIdSignup')).toEqual([signup.id]);
    expect(await exported(subject, 'DsIdNote')).toEqual([]);
    expect(await exported(subject, 'DsIdPerson')).toEqual([]);
    expect(await planned(subject)).toEqual({ DsIdSignup: { deleted: 1, anonymized: 0 } });

    await new SubjectErasureExecutor(subject, async () => {}, registry).run();
    expect(await Signup.find({}, { email: 1 }).lean()).toEqual([
      expect.objectContaining({ email: 'someone@example.com' }),
    ]);
    expect(await Note.countDocuments()).toBe(1);
  });

  it('matches an account by user id', async () => {
    const me = await Person.create({ email: 'me@example.com' });
    const note = await Note.create({ ownerId: me._id });
    await Note.create({ ownerId: new mongoose.Types.ObjectId() });
    const subject = accountDataSubject({ id: me.id, email: me.email });

    expect(await exported(subject, 'DsIdNote')).toEqual([note.id]);
    expect(await exported(subject, 'DsIdPerson')).toEqual([me.id]);
    expect(await planned(subject)).toMatchObject({ DsIdNote: { deleted: 1 }, DsIdPerson: { deleted: 1 } });
  });

  it('counts a document matched by both user id and email once', async () => {
    const me = await Person.create({ email: 'me@example.com' });
    const thread = await Thread.create({ ownerId: me._id, contactEmail: 'me@example.com' });
    const subject = accountDataSubject({ id: me.id, email: me.email });

    expect(await exported(subject, 'DsIdThread')).toEqual([thread.id]);
    expect((await planned(subject)).DsIdThread).toEqual({ deleted: 0, anonymized: 1 });
  });

  it('compares email ignoring case and surrounding whitespace', async () => {
    const stored = await Signup.create({ email: 'person@example.com' });
    const subject = emailOnlyDataSubject(['  Person@Example.COM ']);

    expect(await exported(subject, 'DsIdSignup')).toEqual([stored.id]);
    expect(await planned(subject)).toEqual({ DsIdSignup: { deleted: 1, anonymized: 0 } });
  });

  it("matches an account's previous address after it changed", async () => {
    const me = await Person.create({ email: 'new@example.com' });
    const old = await Signup.create({ email: 'old@example.com' });
    const current = await Signup.create({ email: 'new@example.com' });
    const subject = accountDataSubject({ id: me.id, email: me.email, previousEmails: ['old@example.com'] });

    expect((await exported(subject, 'DsIdSignup')).sort()).toEqual([old.id, current.id].sort());
  });

  it('adds the addresses a request names to an account', async () => {
    const me = await Person.create({ email: 'me@example.com' });
    const given = await Signup.create({ email: 'alias@example.com' });
    const subject = accountDataSubject({ id: me.id, email: me.email }, ['alias@example.com']);

    expect(await exported(subject, 'DsIdSignup')).toEqual([given.id]);
  });
});

describe('accountlessSubject', () => {
  it('refuses an address that is an account email, current or previous', async () => {
    const account = await User.collection.insertOne({
      username: 'changed',
      email: 'Current@Example.com',
      previousEmails: ['former@example.com'],
    });

    await expect(accountlessSubject(['current@example.com'])).rejects.toThrow(String(account.insertedId));
    await expect(accountlessSubject([' FORMER@example.com'])).rejects.toThrow(String(account.insertedId));
    await expect(accountlessSubject(['nobody@example.com'])).resolves.toEqual({
      userId: null,
      emails: ['nobody@example.com'],
    });
  });

  it('matches an address with pattern characters literally', async () => {
    const plus = await User.collection.insertOne({ username: 'plus', email: 'A+B@x.com' });
    const dot = await User.collection.insertOne({ username: 'dot', email: 'a.b@x.com', previousEmails: ['c+d@x.com'] });

    await expect(findAccountsWithEmails(['a+b@x.com'])).resolves.toEqual([String(plus.insertedId)]);
    await expect(findAccountsWithEmails(['c+d@x.com'])).resolves.toEqual([String(dot.insertedId)]);
    await expect(
      findAccountsWithEmails(['aXb@x.com', 'axb@x.com', 'ab@x.com', 'aab@x.com', 'cd@x.com'])
    ).resolves.toEqual([]);
  });

  it('finds accounts through index seeks, not a collection scan', async () => {
    await User.createIndexes();
    const explained = await User.find(accountsHoldingEmailsFilter(['a@x.com']))
      .collation(ACCOUNT_EMAIL_COLLATION)
      .explain('queryPlanner');
    const plan = JSON.stringify(explained);
    expect(plan).toContain('email_ci');
    expect(plan).toContain('user_previousEmails_ci');
    expect(plan).not.toContain('COLLSCAN');
  });

  it('refuses a request with no usable address', async () => {
    await expect(accountlessSubject(['  '])).rejects.toThrow('at least one email address');
  });
});

describe('resolveAccountDataSubject', () => {
  it('keeps a released previous address only while no other account holds it', async () => {
    const me = new mongoose.Types.ObjectId();
    await User.collection.insertOne({
      _id: me,
      username: 'mover',
      email: 'now@example.com',
      previousEmails: ['kept@example.com', 'reclaimed@example.com', 'shared@example.com'],
    });
    await User.collection.insertOne({ username: 'claimant', email: 'Reclaimed@Example.com' });
    await User.collection.insertOne({
      username: 'sharer',
      email: 'other@example.com',
      previousEmails: ['shared@example.com'],
    });

    const subject = await resolveAccountDataSubject({
      id: String(me),
      email: 'now@example.com',
      previousEmails: ['kept@example.com', 'reclaimed@example.com', 'shared@example.com'],
    });

    expect(subject).toEqual({ userId: String(me), emails: ['now@example.com', 'kept@example.com'] });
  });
});
