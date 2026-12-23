import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { createMongoServer } from './__test__/createMongoServer';
import { createModelCollections, createModelIndexes } from './modelStorageSync';
import { ModalModel } from './models/social/ModalModel';
import { OrgGitHubConnection } from './models/infra/integrations/OrgGitHubConnectionModel';
import { EmailJob } from './models/infra/email/EmailJobModel';
import { EmailTemplate } from './models/infra/email/EmailTemplateModel';

let server: Awaited<ReturnType<typeof createMongoServer>>;
const logger = { info: vi.fn(), warn: vi.fn() };
let failedIndexes: string[];

const rejectsDuplicate = async (promise: Promise<unknown>) => {
  await expect(promise).rejects.toMatchObject({ code: 11000 });
};

beforeAll(async () => {
  server = await createMongoServer();
  await mongoose.connect(server.getUri('partial-index-specs'), { autoIndex: false, autoCreate: false });
  await createModelCollections(mongoose, logger);
  const { failed } = await createModelIndexes(mongoose, logger);
  failedIndexes = failed.map(f => `${f.collection}.${f.index}`);
});
afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const meta = (extra: Record<string, unknown>) => ({
  correlationId: 'c',
  modelUsed: 'm',
  generatedAt: new Date(),
  ...extra,
});

describe('Modal partial indexes', () => {
  const modals = () => ModalModel.collection;

  it('builds every Modal index', async () => {
    expect(failedIndexes.filter(name => name.startsWith('modals.'))).toEqual([]);
    const names = (await modals().indexes()).map(i => i.name);
    expect(names).toEqual(
      expect.arrayContaining(['generation_date_environment_unique', 'source_modal_id_unique', 'sync_query_index'])
    );
  });

  it('rejects a duplicate generation date and environment, allows missing or null dates', async () => {
    await modals().insertOne({ generationMetadata: meta({ generatedDate: '2026-01-01', environment: 'dev' }) });
    await rejectsDuplicate(
      modals().insertOne({ generationMetadata: meta({ generatedDate: '2026-01-01', environment: 'dev' }) })
    );
    await modals().insertOne({ generationMetadata: meta({ generatedDate: '2026-01-01', environment: 'production' }) });
    await modals().insertMany([
      { title: 'none-1' },
      { title: 'none-2' },
      { generationMetadata: meta({ environment: 'dev' }) },
      { generationMetadata: meta({ environment: 'dev' }) },
      { generationMetadata: meta({ generatedDate: null, environment: 'dev' }) },
      { generationMetadata: meta({ generatedDate: null, environment: 'dev' }) },
    ]);
  });

  it('rejects a duplicate sourceModalId, allows missing or null ids', async () => {
    await modals().insertOne({ generationMetadata: meta({ sourceModalId: 's1', environment: 'dev' }) });
    await rejectsDuplicate(
      modals().insertOne({ generationMetadata: meta({ sourceModalId: 's1', environment: 'dev' }) })
    );
    await modals().insertMany([
      { generationMetadata: meta({ environment: 'dev' }) },
      { generationMetadata: meta({ sourceModalId: null, environment: 'dev' }) },
      { generationMetadata: meta({ sourceModalId: null, environment: 'dev' }) },
    ]);
  });
});

describe('OrgGitHubConnection organization index', () => {
  const connections = () => OrgGitHubConnection.collection;

  it('builds, rejects a duplicate organizationId, allows several missing or null', async () => {
    expect(failedIndexes.filter(name => name.startsWith('orggithubconnections.'))).toEqual([]);
    await connections().insertOne({ organizationId: 'org-1' });
    await rejectsDuplicate(connections().insertOne({ organizationId: 'org-1' }));
    await connections().insertMany([
      { isSystemDefault: true },
      { isSystemDefault: false },
      { organizationId: null },
      { organizationId: null },
    ]);
  });
});

describe('EmailJob draft key index', () => {
  const jobs = () => EmailJob.collection;

  it('builds the draft key index', async () => {
    expect(failedIndexes.filter(name => name.startsWith('emailjobs.'))).toEqual([]);
    expect((await jobs().indexes()).map(i => i.name)).toContain('draft_key_unique');
  });

  it('rejects a second job with the same draft key, allows any number without one', async () => {
    await jobs().insertOne({ name: 'a', draftKey: 'draft-key-1' });
    await rejectsDuplicate(jobs().insertOne({ name: 'b', draftKey: 'draft-key-1' }));
    await jobs().insertMany([
      { name: 'c' },
      { name: 'd' },
      { name: 'e', draftKey: null },
      { name: 'f', draftKey: null },
    ]);
  });
});

describe('newsletter issue indexes', () => {
  const jobs = () => EmailJob.collection;
  const templates = () => EmailTemplate.collection;

  it('builds one on campaigns and one on templates', async () => {
    expect(failedIndexes.filter(name => /^email(jobs|templates)\./.test(name))).toEqual([]);
    expect((await jobs().indexes()).map(i => i.name)).toContain('newsletter_issue_unique');
    expect((await templates().indexes()).map(i => i.name)).toContain('newsletter_issue_unique');
  });

  it('rejects a second campaign for one issue, allows any number without one', async () => {
    await jobs().insertOne({ name: 'n-a', newsletter: { issueId: 'issue-1' } });
    await rejectsDuplicate(jobs().insertOne({ name: 'n-b', newsletter: { issueId: 'issue-1' } }));
    await jobs().insertMany([
      { name: 'n-c' },
      { name: 'n-d' },
      { name: 'n-e', newsletter: null },
      { name: 'n-f', newsletter: null },
      { name: 'n-g', newsletter: { issueId: null } },
      { name: 'n-h', newsletter: { issueId: null } },
    ]);
  });

  it('rejects a second template for one issue, allows any number without one', async () => {
    await templates().insertOne({ slug: 'n-a', newsletterIssueId: 'issue-1' });
    await rejectsDuplicate(templates().insertOne({ slug: 'n-b', newsletterIssueId: 'issue-1' }));
    await templates().insertMany([
      { slug: 'n-c' },
      { slug: 'n-d' },
      { slug: 'n-e', newsletterIssueId: null },
      { slug: 'n-f', newsletterIssueId: null },
    ]);
  });
});
