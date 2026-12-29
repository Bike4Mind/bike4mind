import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { createMongoServer } from '../../__test__/createMongoServer';
import { ExploreDailyTotal, exploreDailyTotalRepository } from './ExploreDailyTotalModel';

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await createMongoServer();
  await mongoose.connect(mongod.getUri());
  await ExploreDailyTotal.createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

afterEach(async () => {
  await ExploreDailyTotal.deleteMany({});
});

const stored = () => ExploreDailyTotal.find({}, { _id: 0 }).sort({ day: 1, metric: 1 }).lean();

describe('exploreDailyTotalRepository', () => {
  it('keeps one row per UTC day and metric, holding only the day, metric and count', async () => {
    const lateEvening = new Date('2027-01-04T23:59:59.999Z');
    const nextDay = new Date('2027-01-05T00:00:00.000Z');
    await exploreDailyTotalRepository.increment('visit', lateEvening);
    await exploreDailyTotalRepository.increment('visit', lateEvening);
    await exploreDailyTotalRepository.increment('page_open', lateEvening);
    await exploreDailyTotalRepository.increment('visit', nextDay);

    expect(await stored()).toEqual([
      { day: '2027-01-04', metric: 'page_open', count: 1 },
      { day: '2027-01-04', metric: 'visit', count: 2 },
      { day: '2027-01-05', metric: 'visit', count: 1 },
    ]);
  });

  it('loses no event when the first ones of a day arrive together', async () => {
    const at = new Date('2027-01-04T12:00:00.000Z');
    await Promise.all(Array.from({ length: 25 }, () => exploreDailyTotalRepository.increment('visit', at)));
    expect(await stored()).toEqual([{ day: '2027-01-04', metric: 'visit', count: 25 }]);
  });
});
