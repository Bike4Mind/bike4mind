import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from '../../../__test__/createMongoServer';
import DlqFixLinkModel, { dlqFixLinkRepository } from './DlqFixLinkModel';

const link = { queueLabel: 'q', signature: 'abc', repository: 'o/r', attachedBy: 'u1', attachedAt: new Date() };
const check = { runningCommit: 'a'.repeat(40), status: 'verified' as const, checkedAt: new Date() };

describe('DLQ fix links', () => {
  let mongo: Awaited<ReturnType<typeof createMongoServer>>;
  beforeAll(async () => {
    mongo = await createMongoServer();
    await mongoose.connect(mongo.getUri());
    await DlqFixLinkModel.init();
  });
  afterAll(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  it('keeps one link per signature and drops the old check when the PR changes', async () => {
    expect(await dlqFixLinkRepository.attach({ ...link, pullNumber: 1 })).toBeNull();
    await dlqFixLinkRepository.recordCheck({ ...link, pullNumber: 1 }, check);
    expect((await dlqFixLinkRepository.find('q', 'abc'))?.check?.status).toBe('verified');
    expect(await dlqFixLinkRepository.attach({ ...link, pullNumber: 2 })).toEqual({ repository: 'o/r', pullNumber: 1 });
    const replaced = await dlqFixLinkRepository.find('q', 'abc');
    expect(replaced).toMatchObject({ pullNumber: 2 });
    expect(replaced?.check).toBeUndefined();
    expect(await DlqFixLinkModel.countDocuments()).toBe(1);
  });
  it('ignores a check for a PR that has since been replaced', async () => {
    await dlqFixLinkRepository.attach({ ...link, pullNumber: 3 });
    await dlqFixLinkRepository.recordCheck({ ...link, pullNumber: 2 }, check);
    expect((await dlqFixLinkRepository.find('q', 'abc'))?.check).toBeUndefined();
  });
});
