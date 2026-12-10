import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { FeedbackStatus, FeedbackType, type IFeedbackRoutingRule } from '@bike4mind/common';
import { connectTestDB, disconnectTestDB, cleanupTestDB } from '../../__test__/utils';
import { FeedbackModel } from './FeedbackModel';
import { FeedbackRoutingRuleModel, FeedbackRoutingTeamModel } from './FeedbackRoutingModel';
import { assignFeedback, claimEscalationStep, escalationDue, matchRule, pickMember } from './feedbackRouting';
import { User } from '../auth/UserModel';

const rule = (fields: Partial<IFeedbackRoutingRule> & { order: number }) => ({
  _id: `rule-${fields.order}`,
  teamId: 't',
  enabled: true,
  ...fields,
});
const report = {
  subject: 'product' as const,
  type: FeedbackType.BUG,
  organizationId: null,
  clientContext: { path: '/notebooks/abc', platform: 'web' as const },
};

describe('matchRule', () => {
  it('returns the first enabled match by order, not by array position', () => {
    const rules = [
      rule({ order: 2 }),
      rule({ order: 1, enabled: false }),
      rule({ order: 0, type: [FeedbackType.BUG] }),
    ];
    expect(matchRule(report, undefined, rules)?._id).toBe('rule-0');
  });

  it('breaks an order tie by the older rule id', () => {
    const rules = [
      { ...rule({ order: 1 }), _id: 'b-newer' },
      { ...rule({ order: 1 }), _id: 'a-older' },
    ];
    expect(matchRule(report, undefined, rules)?._id).toBe('a-older');
  });

  it('requires every set field to match', () => {
    expect(matchRule(report, undefined, [rule({ order: 0, type: [FeedbackType.BUG], platform: ['ios'] })])).toBe(
      undefined
    );
    expect(matchRule(report, undefined, [rule({ order: 0, pathPrefix: '/notebooks' })])?._id).toBe('rule-0');
    expect(matchRule(report, undefined, [rule({ order: 0, pathPrefix: '/admin' })])).toBe(undefined);
    expect(matchRule(report, undefined, [rule({ order: 0, subject: ['help'] })])).toBe(undefined);
  });

  it('matches AI fields only when labels exist', () => {
    const aiRule = rule({ order: 0, aiArea: ['billing'], aiSeverity: ['blocking'] });
    expect(matchRule(report, undefined, [aiRule])).toBe(undefined);
    expect(matchRule(report, { area: 'billing', severity: 'minor' }, [aiRule])).toBe(undefined);
    expect(matchRule(report, { area: 'billing', severity: 'blocking' }, [aiRule])?._id).toBe('rule-0');
  });

  it('matches organization ids case-insensitively', () => {
    const orgRule = rule({ order: 0, organizationId: ['AAAAAAAAAAAAAAAAAAAAAAAA'] });
    expect(matchRule({ ...report, organizationId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }, undefined, [orgRule])?._id).toBe(
      'rule-0'
    );
    expect(matchRule(report, undefined, [orgRule])).toBe(undefined);
  });
});

describe('pickMember', () => {
  const staff = new Set(['a', 'b', 'c']);
  it('picks the fewest open, skipping away and non-staff members', () => {
    const members = [
      { userId: 'a', away: false },
      { userId: 'b', away: true },
      { userId: 'x', away: false },
      { userId: 'c', away: false },
    ];
    const counts = new Map([
      ['a', 3],
      ['c', 1],
    ]);
    expect(pickMember(members, counts, staff)?.userId).toBe('c');
  });

  it('breaks a tie by the oldest last pick, never-picked first', () => {
    const members = [
      { userId: 'a', away: false, lastAssignedAt: new Date(2000) },
      { userId: 'b', away: false, lastAssignedAt: new Date(1000) },
      { userId: 'c', away: false },
    ];
    expect(pickMember(members, new Map(), staff)?.userId).toBe('c');
    expect(pickMember(members.slice(0, 2), new Map(), staff)?.userId).toBe('b');
  });

  it('returns undefined when nobody can take it', () => {
    expect(pickMember([{ userId: 'a', away: true }], new Map(), staff)).toBe(undefined);
  });
});

describe('escalationDue', () => {
  const hours = { remind: 24, team: 48, triage: 72 };
  const assignedAt = new Date('2026-12-01T00:00:00Z');
  const at = (h: number) => new Date(assignedAt.getTime() + h * 3600_000);

  it('gives the next step once its hour has passed', () => {
    expect(escalationDue({ assignedAt, escalationLevel: 0 }, hours, undefined, at(23.9))).toBe(null);
    expect(escalationDue({ assignedAt, escalationLevel: 0 }, hours, undefined, at(24))).toBe(1);
    expect(escalationDue({ assignedAt, escalationLevel: 1 }, hours, undefined, at(47))).toBe(null);
    expect(escalationDue({ assignedAt, escalationLevel: 1 }, hours, undefined, at(48))).toBe(2);
    expect(escalationDue({ assignedAt, escalationLevel: 2 }, hours, undefined, at(72))).toBe(3);
    expect(escalationDue({ assignedAt, escalationLevel: 3 }, hours, undefined, at(500))).toBe(null);
  });

  it('moves one step at a time even when several are overdue', () => {
    expect(escalationDue({ assignedAt }, hours, undefined, at(100))).toBe(1);
  });

  it('halves the hours for the top severity only', () => {
    expect(escalationDue({ assignedAt }, hours, 'blocking', at(12))).toBe(1);
    expect(escalationDue({ assignedAt }, hours, 'major', at(12))).toBe(null);
  });
});

describe('assignFeedback', () => {
  let mongoServer: MongoMemoryServer;
  beforeAll(async () => {
    mongoServer = await connectTestDB();
  }, 30000);
  afterAll(async () => {
    if (mongoServer) await disconnectTestDB(mongoServer);
  }, 30000);
  beforeEach(async () => {
    await cleanupTestDB();
  });

  const makeUser = async (isAdmin: boolean) =>
    String(
      (
        await User.collection.insertOne({
          username: `u${new mongoose.Types.ObjectId()}`,
          email: `${new mongoose.Types.ObjectId()}@example.com`,
          isAdmin,
          adminRoleIds: [],
        })
      ).insertedId
    );
  const makeReport = async (fields: Record<string, unknown> = {}) =>
    String(
      (
        await FeedbackModel.create({
          userId: 'reporter',
          username: 'reporter',
          status: FeedbackStatus.New,
          subject: 'product',
          type: FeedbackType.BUG,
          contentStored: false,
          ...fields,
        })
      )._id
    );

  it('assigns a matched rule team member, and only once', async () => {
    const staffer = await makeUser(true);
    const team = await FeedbackRoutingTeamModel.create({ name: 'Bugs', members: [{ userId: staffer, away: false }] });
    const ruleDoc = await FeedbackRoutingRuleModel.create({ order: 0, teamId: String(team._id), type: ['Bug'] });
    const id = await makeReport();

    const first = await assignFeedback(id);
    expect(first).toMatchObject({ assigneeId: staffer, ruleId: String(ruleDoc._id) });
    expect(await assignFeedback(id)).toBe(null);
    const saved = await FeedbackModel.findById(id).lean();
    expect(saved).toMatchObject({ assigneeId: staffer, routingTeamId: String(team._id), escalationLevel: 0 });
    const updatedTeam = await FeedbackRoutingTeamModel.findById(team._id).lean();
    expect(updatedTeam?.members[0].lastAssignedAt).toBeInstanceOf(Date);
  });

  it('still returns the assignment when the round-robin bookkeeping fails', async () => {
    const staffer = await makeUser(true);
    await FeedbackRoutingTeamModel.create({ name: 'Triage', isTriage: true, members: [{ userId: staffer }] });
    const spy = vi
      .spyOn(FeedbackRoutingTeamModel, 'updateOne')
      .mockImplementationOnce(() => Promise.reject(new Error('down')) as never);
    expect(await assignFeedback(await makeReport())).toMatchObject({ assigneeId: staffer });
    spy.mockRestore();
  });

  it('allows only one triage team', async () => {
    await FeedbackRoutingTeamModel.createIndexes();
    await FeedbackRoutingTeamModel.create({ name: 'A', isTriage: true, members: [] });
    await FeedbackRoutingTeamModel.create({ name: 'B', isTriage: false, members: [] });
    await expect(FeedbackRoutingTeamModel.create({ name: 'C', isTriage: true, members: [] })).rejects.toThrow(
      /duplicate key/
    );
  });

  it('falls back to triage when no rule matches or the team has no staff present', async () => {
    const triager = await makeUser(true);
    const notStaff = await makeUser(false);
    await FeedbackRoutingTeamModel.create({ name: 'Triage', isTriage: true, members: [{ userId: triager }] });
    const empty = await FeedbackRoutingTeamModel.create({ name: 'Empty', members: [{ userId: notStaff }] });
    await FeedbackRoutingRuleModel.create({ order: 0, teamId: String(empty._id), type: ['Bug'] });

    expect(await assignFeedback(await makeReport())).toMatchObject({ assigneeId: triager, ruleId: undefined });
    expect(await assignFeedback(await makeReport({ type: FeedbackType.FEEDBACK }))).toMatchObject({
      assigneeId: triager,
    });
  });

  it('leaves closed reports and setups with no triage team alone', async () => {
    expect(await assignFeedback(await makeReport())).toBe(null);
    const staffer = await makeUser(true);
    await FeedbackRoutingTeamModel.create({ name: 'Triage', isTriage: true, members: [{ userId: staffer }] });
    expect(await assignFeedback(await makeReport({ status: FeedbackStatus.Closed }))).toBe(null);
  });

  it('lets only one caller win each escalation step, and stops when the report leaves New', async () => {
    const assignedAt = new Date(0);
    const id = await makeReport({ assigneeId: 'owner', assignedAt });
    const now = new Date();
    const wins = await Promise.all([
      claimEscalationStep(id, 'owner', assignedAt, 0, now),
      claimEscalationStep(id, 'owner', assignedAt, 0, now),
    ]);
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await claimEscalationStep(id, 'someone-else', assignedAt, 1, now)).toBe(false);
    await FeedbackModel.updateOne({ _id: id }, { status: FeedbackStatus.InProgress }, { runValidators: true });
    expect(await claimEscalationStep(id, 'owner', assignedAt, 1, now)).toBe(false);
    expect((await FeedbackModel.findById(id).lean())?.escalationLevel).toBe(1);
  });

  it('refuses a stale claim after a reopen or a reassign away and back restarted the clock', async () => {
    const seenAt = new Date(0);
    const id = await makeReport({ assigneeId: 'owner', assignedAt: seenAt });
    // What a reopen to New, or reassigning back to the same owner, writes between read and claim.
    await FeedbackModel.updateOne(
      { _id: id },
      { $set: { assignedAt: new Date(), escalationLevel: 0 }, $unset: { lastEscalatedAt: '' } },
      { runValidators: true }
    );
    expect(await claimEscalationStep(id, 'owner', seenAt, 0, new Date())).toBe(false);
    expect((await FeedbackModel.findById(id).lean())?.escalationLevel).toBe(0);
  });
});
