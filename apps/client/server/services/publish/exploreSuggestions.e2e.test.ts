import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import {
  createMongoServer,
  MONGO_TEST_TIMEOUT_MS,
} from '../../../../../packages/database/src/__test__/createMongoServer';
import {
  Artifact,
  ArtifactContent,
  ExploreSuggestionState,
  exploreSuggestionStateRepository,
  Project,
  PublishedArtifact,
  Session,
} from '@bike4mind/database';

const mocks = vi.hoisted(() => ({ open: vi.fn(async () => false), log: vi.fn(async () => undefined) }));
vi.mock('./exploreAccess', () => ({ isExplorePublicOpen: mocks.open }));
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({ logEventSafe: mocks.log, logEvent: mocks.log }));

import { answerExploreSuggestion, listExploreSuggestions, readExploreSuggestion } from './exploreSuggestions';

vi.setConfig({ testTimeout: MONGO_TEST_TIMEOUT_MS, hookTimeout: MONGO_TEST_TIMEOUT_MS });

const OWNER = 'owner-1';
const OTHER = 'owner-2';
const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);

let mongoServer: MongoMemoryServer;
beforeAll(async () => {
  mongoServer = await createMongoServer();
  await mongoose.connect(mongoServer.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await mongoose.connection.dropDatabase();
});

/** Written past the model, so a test can hold any state a stored artifact could be in. */
async function makeArtifact(id: string, over: Record<string, unknown> = {}, contents = ['one', 'two', 'three']) {
  await Artifact.collection.insertOne({
    id,
    type: 'html',
    title: `Title of ${id}`,
    userId: OWNER,
    visibility: 'private',
    permissions: { canRead: [OWNER], canWrite: [OWNER], canDelete: [OWNER], isPublic: false },
    status: 'draft',
    version: contents.length,
    deletedAt: null,
    createdAt: daysAgo(20),
    updatedAt: daysAgo(3),
    ...over,
  });
  await ArtifactContent.collection.insertMany(
    contents.map((content, index) => ({ artifactId: id, version: index + 1, content, contentHash: `hash:${content}` }))
  );
}
async function makeSession(over: Record<string, unknown> = {}): Promise<string> {
  const { insertedId } = await Session.collection.insertOne({
    name: 'Chat',
    userId: OWNER,
    lastUpdated: new Date(),
    firstCreated: new Date(),
    ...over,
  });
  return String(insertedId);
}
const makePage = (artifactId: string, over: Record<string, unknown> = {}) =>
  PublishedArtifact.collection.insertOne({
    publicId: `page-${artifactId}`,
    ownerId: OWNER,
    tier: 'user',
    scopeId: OWNER,
    slug: artifactId,
    source: { kind: 'bundle', artifactId },
    deletedAt: null,
    ...over,
  });
const suggestedIds = async (artifactId?: string) =>
  (await listExploreSuggestions(OWNER, artifactId)).map(suggestion => suggestion.artifactId);
const notFound = expect.objectContaining({ statusCode: 404 });

const shares = (field: string) => ({
  permissions: { canRead: [OWNER], canWrite: [OWNER], canDelete: [OWNER], isPublic: false, [field]: [OWNER, OTHER] },
});
const NEVER_OFFERED: Record<string, () => Promise<unknown>> = {
  "someone else's": () => makeArtifact('x', { userId: OTHER }),
  "someone else's, shared with the caller": () => makeArtifact('x', { userId: OTHER, ...shares('canRead') }),
  'a deleted one': () => makeArtifact('x', { deletedAt: new Date() }),
  'an organization one': () => makeArtifact('x', { organizationId: 'org-1' }),
  'a project one': () => makeArtifact('x', { projectId: 'project-1' }),
  'one others can read': () => makeArtifact('x', shares('canRead')),
  'one others can write': () => makeArtifact('x', shares('canWrite')),
  'one others can delete': () => makeArtifact('x', shares('canDelete')),
  'one open to everyone': () => makeArtifact('x', { permissions: { canRead: [OWNER], isPublic: true } }),
  'a public one': () => makeArtifact('x', { visibility: 'public' }),
  'a project-visible one': () => makeArtifact('x', { visibility: 'project' }),
  'one marked published': () => makeArtifact('x', { publishedAt: new Date() }),
  'one made in a temporary chat': () => makeArtifact('x', { retentionMode: 'temporary' }),
  'another type': () => makeArtifact('x', { type: 'mermaid' }),
  'a published one': async () => (await makeArtifact('x'), makePage('x')),
  'one published and taken down again': async () => (await makeArtifact('x'), makePage('x', { deletedAt: new Date() })),
  "one from an organization's chat": async () =>
    makeArtifact('x', { sessionId: await makeSession({ organizationId: 'org-1' }) }),
  'one from a shared chat': async () =>
    makeArtifact('x', { sessionId: await makeSession({ users: [{ userId: OTHER, permissions: ['read'] }] }) }),
  'one from a chat shared with a group': async () =>
    makeArtifact('x', { sessionId: await makeSession({ groups: [{ groupId: 'g', permissions: ['read'] }] }) }),
  "one from someone else's chat": async () => makeArtifact('x', { sessionId: await makeSession({ userId: OTHER }) }),
  'one from a chat in a project': async () => {
    const sessionId = await makeSession();
    await Project.collection.insertOne({ name: 'P', userId: OWNER, sessionIds: [sessionId.toUpperCase()] });
    await makeArtifact('x', { sessionId });
  },
  'one with two versions': () => makeArtifact('x', {}, ['one', 'two']),
  'one saved three times with the same content twice': () => makeArtifact('x', {}, ['one', 'two', 'two']),
};

describe('listExploreSuggestions (real database)', () => {
  it("offers the caller's own private artifacts, the most edited first, then the newest, at most three", async () => {
    await makeArtifact('older', { updatedAt: daysAgo(9), sessionId: await makeSession() });
    await makeArtifact('newer', { type: 'react' });
    await makeArtifact('oldest', { updatedAt: daysAgo(30) });
    await makeArtifact('edited-most', { updatedAt: daysAgo(40) }, ['a', 'b', 'c', 'd', 'e']);
    expect(await listExploreSuggestions(OWNER)).toEqual([
      { artifactId: 'edited-most', type: 'html', title: 'Title of edited-most', editCount: 4 },
      { artifactId: 'newer', type: 'react', title: 'Title of newer', editCount: 2 },
      { artifactId: 'older', type: 'html', title: 'Title of older', editCount: 2 },
    ]);
  });

  it('counts changes of content, not the version number', async () => {
    // Version 9 of the artifact, with gaps and a save that changed nothing: a, b, b, a is two changes.
    await makeArtifact('gaps', { version: 9 }, ['a', 'b', 'b', 'a']);
    expect((await listExploreSuggestions(OWNER))[0].editCount).toBe(2);
  });

  it.each(Object.entries(NEVER_OFFERED))('never offers %s', async (_name, seed) => {
    await seed();
    await makeArtifact('eligible');
    expect(await suggestedIds()).toEqual(['eligible']);
    expect(await suggestedIds('x')).toEqual([]);
  });

  it('waits a day after the last change and forgets after 90 days, except for the one that is open', async () => {
    await makeArtifact('today', { updatedAt: daysAgo(0.5) });
    await makeArtifact('forgotten', { updatedAt: daysAgo(91) });
    expect(await suggestedIds()).toEqual([]);
    expect(await suggestedIds('today')).toEqual(['today']);
  });
});

it('looks past the most saved artifacts when those cannot be suggested', async () => {
  for (let index = 0; index < 31; index++) {
    await makeArtifact(`out-${index}`, { version: 50 });
    await makePage(`out-${index}`);
  }
  await makeArtifact('eligible');
  expect(await suggestedIds()).toEqual(['eligible']);
});

it.each([
  ['live', null],
  ['taken down', new Date()],
])('leaves out a file that went out inside a published app (%s)', async (_name, deletedAt) => {
  const sessionId = await makeSession();
  const file = { type: 'react', identifier: 'chart' };
  await makeArtifact('app', { type: 'react', identifier: 'app', sessionId });
  await makePage('app', { deletedAt, source: { kind: 'bundle', artifactId: 'app', reactSiblings: ['chart'] } });
  await makeArtifact('chart', { ...file, sessionId });
  await makeArtifact('same-name-elsewhere', { ...file, sessionId: await makeSession() });
  expect(await suggestedIds()).toEqual(['same-name-elsewhere']);
  await expect(readExploreSuggestion(OWNER, 'chart')).rejects.toEqual(notFound);
});

describe('dismissals (real database)', () => {
  const dismiss = (id: string) => answerExploreSuggestion(OWNER, id, 'dismiss');
  const undo = (id: string) => answerExploreSuggestion(OWNER, id, 'undo');
  const answers = () =>
    (mocks.log.mock.calls as unknown as [{ metadata: unknown }][]).map(([{ metadata }]) => metadata);
  beforeEach(async () => {
    for (const id of ['a', 'b', 'c', 'd']) await makeArtifact(id);
  });

  it('hide the artifact for good in both places, and only for this account', async () => {
    await dismiss('a');
    expect(await suggestedIds()).toEqual(expect.not.arrayContaining(['a']));
    expect(await suggestedIds('a')).toEqual([]);
    expect(await ExploreSuggestionState.countDocuments()).toBe(1);
    expect(answers()).toEqual([{ answer: 'dismissed' }]);
  });

  it('pause everything for 30 days after three in a row, then resume without the dismissed ones', async () => {
    for (const id of ['a', 'b', 'c']) await dismiss(id);
    expect(await suggestedIds()).toEqual([]);
    expect(await suggestedIds('d')).toEqual([]);
    const in29Days = new Date(Date.now() + 29 * DAY_MS);
    const in31Days = new Date(Date.now() + 31 * DAY_MS);
    expect(await listExploreSuggestions(OWNER, 'd', in29Days)).toEqual([]);
    expect(await listExploreSuggestions(OWNER, 'd', in31Days)).toHaveLength(1);
    expect(await listExploreSuggestions(OWNER, 'a', in31Days)).toEqual([]);
  });

  it('count the same artifact once, from two tabs too', async () => {
    await Promise.all([dismiss('a'), dismiss('a'), dismiss('a')]);
    await dismiss('b');
    expect(await suggestedIds('d')).toEqual(['d']);
    expect(answers()).toHaveLength(2);
  });

  it('are taken back by Undo, with the pause the last one started', async () => {
    for (const id of ['a', 'b', 'c']) await dismiss(id);
    await undo('c');
    expect((await suggestedIds()).sort()).toEqual(['c', 'd']);
    await undo('c');
    expect(answers().at(-1)).toEqual({ answer: 'undone' });
    expect(answers()).toHaveLength(4);
    // Two in a row are still on record, so the next one pauses again.
    await dismiss('d');
    expect(await suggestedIds()).toEqual([]);
  });

  it.each(['a', 'b', 'c'])('end the pause when any of the three is undone: %s', async undone => {
    for (const id of ['a', 'b', 'c']) await dismiss(id);
    await undo(undone);
    expect((await suggestedIds()).sort()).toEqual([undone, 'd'].sort());
    await dismiss('d');
    expect(await suggestedIds()).toEqual([]);
  });

  it('start over once a suggestion is published', async () => {
    await dismiss('a');
    await dismiss('b');
    await makePage('d');
    await answerExploreSuggestion(OWNER, 'd', 'published');
    await makeArtifact('e');
    await dismiss('c');
    expect(await suggestedIds()).toEqual(['e']);
    expect(answers()).toContainEqual({ answer: 'published' });
  });

  it("are refused for someone else's artifact, and nothing is stored or counted", async () => {
    await makeArtifact('theirs', { userId: OTHER });
    await expect(dismiss('theirs')).rejects.toEqual(notFound);
    await expect(dismiss('missing')).rejects.toEqual(notFound);
    expect(await exploreSuggestionStateRepository.find(OWNER)).toBeNull();
    expect(mocks.log).not.toHaveBeenCalled();
  });

  it('are not counted as published without a live page of the caller', async () => {
    await makePage('a', { deletedAt: new Date() });
    await makePage('b', { ownerId: OTHER });
    await expect(answerExploreSuggestion(OWNER, 'a', 'published')).rejects.toEqual(notFound);
    await expect(answerExploreSuggestion(OWNER, 'b', 'published')).rejects.toEqual(notFound);
    expect(mocks.log).not.toHaveBeenCalled();
  });
});

describe('readExploreSuggestion (real database)', () => {
  it('answers with the current version and who would find it', async () => {
    await makeArtifact('app', { type: 'react', metadata: { dependencies: ['recharts'] } });
    expect(await readExploreSuggestion(OWNER, 'app')).toEqual({
      artifactId: 'app',
      type: 'react',
      title: 'Title of app',
      version: 3,
      content: 'three',
      dependencies: ['recharts'],
      audience: 'members',
    });
    mocks.open.mockResolvedValueOnce(true);
    expect((await readExploreSuggestion(OWNER, 'app')).audience).toBe('everyone');
  });

  it.each(Object.entries(NEVER_OFFERED).filter(([name]) => !name.includes('version') && !name.includes('saved')))(
    'refuses %s',
    async (_name, seed) => {
      await seed();
      await expect(readExploreSuggestion(OWNER, 'x')).rejects.toEqual(notFound);
    }
  );

  it('refuses one from a temporary chat that is not marked itself', async () => {
    await makeArtifact('x', { sessionId: await makeSession({ retentionMode: 'temporary' }) });
    await expect(readExploreSuggestion(OWNER, 'x')).rejects.toEqual(notFound);
  });

  it('adds the libraries the code imports to the stored ones, each once', async () => {
    const code =
      "import { Line } from 'recharts';\nimport { Star } from 'lucide-react';\nexport default () => <Star />;";
    await makeArtifact('app', { type: 'react', metadata: { dependencies: ['recharts'] } }, ['one', 'two', code]);
    expect((await readExploreSuggestion(OWNER, 'app')).dependencies).toEqual(['recharts', 'lucide-react']);
  });

  describe('with an app in several files', () => {
    const ENTRY = "import Chart from './chart';\nexport default function App() { return <Chart />; }";
    const makeEntry = (sessionId: string) =>
      makeArtifact('app', { type: 'react', identifier: 'app', sessionId }, ['one', 'two', ENTRY]);
    const makeFile = (id: string, over: Record<string, unknown>, content: string) =>
      makeArtifact(id, { type: 'react', identifier: 'chart', ...over }, [content]);

    it('sends the newest version of each file it imports, and no other', async () => {
      const sessionId = await makeSession();
      await makeEntry(sessionId);
      await makeFile('old', { sessionId, createdAt: daysAgo(9) }, 'export default () => <p>old</p>;');
      await makeFile('new', { sessionId, createdAt: daysAgo(8) }, 'export default () => <p>new</p>;');
      await makeFile('unused', { sessionId, identifier: 'unused' }, 'export default () => <p>unused</p>;');
      const review = await readExploreSuggestion(OWNER, 'app');
      expect(review.content).toBe(ENTRY);
      expect(review.files).toEqual({ chart: 'export default () => <p>new</p>;' });
    });

    it("leaves out files that are deleted, in another chat or someone else's", async () => {
      const sessionId = await makeSession();
      await makeEntry(sessionId);
      await makeFile('deleted', { sessionId, deletedAt: new Date() }, 'export default () => <p>deleted</p>;');
      await makeFile('elsewhere', { sessionId: await makeSession() }, 'export default () => <p>elsewhere</p>;');
      await makeFile('theirs', { sessionId, userId: OTHER }, 'export default () => <p>theirs</p>;');
      expect((await readExploreSuggestion(OWNER, 'app')).files).toBeUndefined();
    });
  });
});
