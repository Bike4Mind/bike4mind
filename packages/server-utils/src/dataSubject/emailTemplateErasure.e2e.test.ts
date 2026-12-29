import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { EmailTemplate } from '@bike4mind/database';
import { EmailCategory } from '@bike4mind/common';
import { createMongoServer, MONGO_TEST_TIMEOUT_MS } from '../../../../packages/database/src/__test__/createMongoServer';
import { buildSendingPolicy, resolveCampaignSender } from '../utils/mailer/sender';
import { DELETED_USER_EMAIL, DELETED_USER_ID } from './placeholder';
import { DATA_HOLDER_REGISTRY } from './registry/index';
import { SubjectErasureExecutor } from './subjectErasureExecutor';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });
vi.mock('sst', () => ({ Resource: new Proxy({}, { get: () => ({ value: 'test', name: 'test' }) }) }));

const JANE = { userId: 'a'.repeat(24), emails: ['jane@example.com'] };
const OTHER_ADMIN = 'b'.repeat(24);
const POLICY = buildSendingPolicy('Example <noreply@example.com>');
const SENDER = { fromName: 'Jane Roe at Acme', replyTo: 'jane@example.com' };

let server: MongoMemoryServer;
beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});
afterEach(async () => {
  await EmailTemplate.collection.deleteMany({});
});

let seq = 0;
/** Stores a template, erases Jane and returns the row as stored. */
const erased = async (fields: Record<string, unknown>) => {
  const { _id } = await EmailTemplate.create({
    name: 'Issue',
    slug: `issue-${++seq}`,
    subject: 'Issue',
    htmlContent: '<p>Hi</p>',
    category: EmailCategory.NEWSLETTER,
    createdBy: JANE.userId,
    ...fields,
  });
  const registry = { EmailTemplate: DATA_HOLDER_REGISTRY.EmailTemplate };
  await new SubjectErasureExecutor(JANE, async () => undefined, registry).run();
  return (await EmailTemplate.findById(_id).lean())!;
};

describe('erasing the author of an email template', () => {
  it.each([
    ['a name and address', SENDER],
    ['a name alone', { fromName: SENDER.fromName }],
    ['an address stored in another case', { ...SENDER, replyTo: 'Jane@Example.com' }],
  ])('sends a newsletter saved with %s from the global sender', async (_case, sender) => {
    const template = await erased({ newsletterIssueId: 'issue-1', ...sender });

    expect(template.createdBy).toBe(DELETED_USER_ID);
    expect(template).not.toHaveProperty('fromName');
    expect(resolveCampaignSender(template, POLICY)).toEqual({});
  });

  it("keeps a shared sender on the person's other templates", async () => {
    const shared = { fromName: 'Product team', replyTo: 'hello@example.com' };
    expect(await erased(shared)).toMatchObject({ createdBy: DELETED_USER_ID, ...shared });
  });

  it("clears the person's address from another admin's template", async () => {
    const template = await erased({ createdBy: OTHER_ADMIN, ...SENDER });

    expect(template).toMatchObject({ createdBy: OTHER_ADMIN, replyTo: DELETED_USER_EMAIL });
    expect(resolveCampaignSender(template, POLICY)).toEqual({});
  });

  it('declares the stored copy as text erasure leaves in place', () => {
    expect(DATA_HOLDER_REGISTRY.EmailTemplate).toMatchObject({
      unmatchedPaths: { htmlContent: expect.any(String), textContent: expect.any(String) },
    });
  });
});
