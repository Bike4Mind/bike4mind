import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { Quest, questRepository, sessionKeysetFilter } from './QuestModel';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
  await Quest.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

const SESSION = new mongoose.Types.ObjectId().toString();

// Mongo versions may place the cursor inside wrapper stages or at the top level.
const findProperties = (value: unknown, name: string): unknown[] => {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(key === name ? [child] : []),
    ...findProperties(child, name),
  ]);
};

// Scoped to the first winning plan: index names under `rejectedPlans` must not satisfy an index check.
const winningPlanIndexNames = (explanation: unknown): unknown[] => {
  const winningPlans = findProperties(explanation, 'winningPlan');
  expect(winningPlans.length).toBeGreaterThanOrEqual(1);
  return findProperties(winningPlans[0], 'indexName');
};

describe('winningPlanIndexNames', () => {
  it('reads the winning plan only, not index names under rejectedPlans', () => {
    const rejectedOnly = {
      queryPlanner: {
        winningPlan: { stage: 'LIMIT', inputStage: { stage: 'IXSCAN', indexName: 'deletedAt_timestamp_id_desc' } },
        rejectedPlans: [{ stage: 'LIMIT', inputStage: { stage: 'IXSCAN', indexName: 'sessionId_timestamp_id' } }],
      },
    };
    expect(winningPlanIndexNames(rejectedOnly)).toEqual(['deletedAt_timestamp_id_desc']);
    expect(findProperties(rejectedOnly, 'indexName')).toContain('sessionId_timestamp_id');
  });
});

describe('findPageAfterBySessionId', () => {
  beforeAll(async () => {
    const base = Date.UTC(2026, 0, 1);
    const docs = Array.from({ length: 300 }, (_, i) => ({
      sessionId: SESSION,
      userId: 'u1',
      // Each consecutive pair shares a timestamp to exercise the _id tiebreak.
      timestamp: new Date(base + Math.floor(i / 2) * 1000),
      prompts: [`p${i}`],
    }));
    docs.push({
      sessionId: new mongoose.Types.ObjectId().toString(),
      userId: 'u2',
      timestamp: new Date(base),
      prompts: ['x'],
    });
    await Quest.collection.insertMany(docs);
    await Quest.collection.insertOne({
      sessionId: SESSION,
      userId: 'u1',
      timestamp: new Date(base + 5),
      prompts: ['gone'],
      deletedAt: new Date(),
    });
  });

  it('walks every live turn once, in (timestamp, _id) order, and reads only one page per call', async () => {
    const seen: string[] = [];
    let after: { timestamp: Date; id: string } | undefined;
    for (;;) {
      const page = await questRepository.findPageAfterBySessionId(SESSION, { limit: 25, after });
      seen.push(...page.map(q => String(q.id)));
      if (page.length < 25) break;
      const last = page[page.length - 1];
      after = { timestamp: last.timestamp as Date, id: String(last.id) };
    }
    const expected = (
      await Quest.collection.find({ sessionId: SESSION, deletedAt: null }).sort({ timestamp: 1, _id: 1 }).toArray()
    ).map(d => String(d._id));
    expect(seen).toEqual(expected);
    expect(seen).toHaveLength(300);

    // Mid-session cursor: the keyset must bound the scan to about one page, not the rest of the session.
    // Explains the filter findPageAfterBySessionId runs, so a dropped $gte bound fails here too.
    const mid = await Quest.collection.findOne({ _id: new mongoose.Types.ObjectId(expected[150]) });
    const explanation: unknown = await Quest.collection
      .find(sessionKeysetFilter(SESSION, { timestamp: mid!.timestamp, id: String(mid!._id) }))
      .sort({ timestamp: 1, _id: 1 })
      .limit(25)
      .explain('executionStats');

    // A SORT-stage check would not discriminate: a backward scan of deletedAt_timestamp_id_desc
    // also yields (timestamp, _id) ascending without one.
    expect(winningPlanIndexNames(explanation)).toContain('sessionId_timestamp_id');
    const [docsExamined] = findProperties(explanation, 'totalDocsExamined');
    expect(docsExamined).toBeLessThanOrEqual(30);

    // The explain above shares the method's filter but not its sort and limit, so profile the
    // real call too: without the $gte bound the planner falls back to a SORT_MERGE at ~49 docs.
    const db = mongoose.connection.db!;
    await db.command({ profile: 2 });
    await questRepository.findPageAfterBySessionId(SESSION, {
      limit: 25,
      after: { timestamp: mid!.timestamp, id: String(mid!._id) },
    });
    await db.command({ profile: 0 });
    const [op] = await db
      .collection('system.profile')
      .find({ ns: `${db.databaseName}.${Quest.collection.collectionName}`, op: 'query' })
      .sort({ ts: -1 })
      .limit(1)
      .toArray();
    expect(op, 'the paged query left no profiler entry to measure').toBeDefined();
    expect(op.docsExamined).toBeLessThanOrEqual(30);
  });

  it('walks the same turns newest first with order=desc, bounding a mid-session scan to about one page', async () => {
    const all = await Quest.collection
      .find({ sessionId: SESSION, deletedAt: null })
      .sort({ timestamp: -1, _id: -1 })
      .toArray();
    const seen: string[] = [];
    let after: { timestamp: Date; id: string } | undefined;
    for (;;) {
      const page = await questRepository.findPageAfterBySessionId(SESSION, { limit: 25, after, order: 'desc' });
      seen.push(...page.map(q => String(q.id)));
      if (page.length < 25) break;
      const last = page[page.length - 1];
      after = { timestamp: last.timestamp as Date, id: String(last.id) };
    }
    expect(seen).toEqual(all.map(d => String(d._id)));
    expect(seen).toHaveLength(300);

    const mid = all[150];
    const explanation: unknown = await Quest.collection
      .find(sessionKeysetFilter(SESSION, { timestamp: mid.timestamp, id: String(mid._id) }, 'desc'))
      .sort({ timestamp: -1, _id: -1 })
      .limit(25)
      .explain('executionStats');
    // A backward scan of the ascending index serves the descending order, so no new index is needed.
    expect(winningPlanIndexNames(explanation)).toContain('sessionId_timestamp_id');
    const [docsExamined] = findProperties(explanation, 'totalDocsExamined');
    expect(docsExamined).toBeLessThanOrEqual(30);
  });
});
