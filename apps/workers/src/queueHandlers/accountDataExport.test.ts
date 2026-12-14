import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { Readable } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import yauzl from 'yauzl';
import type { Context, SQSEvent } from 'aws-lambda';

const USER_ID = 'user-1';
const JOB_ID = '7d0c1f5e-9a7b-4c1e-8f0a-2b3c4d5e6f70';
const KEY = `exports/account-data/${USER_ID}/${JOB_ID}/account-data.zip`;

const h = vi.hoisted(() => ({
  uploaded: null as Buffer | null,
  getMetadata: vi.fn(),
  getContent: vi.fn(),
  genMetadata: vi.fn(),
  genContent: vi.fn(),
  uploadFile: vi.fn(),
  listOverlayKeys: vi.fn(),
  publish: vi.fn(),
  userFindById: vi.fn(),
  leaseClaim: vi.fn(),
  leaseExists: vi.fn(),
  leaseRelease: vi.fn(),
  leaseRenew: vi.fn(),
  permanentDelete: vi.fn(),
  fabFind: vi.fn(),
  mementoFind: vi.fn(),
  artifactFind: vi.fn(),
  artifactContentFind: vi.fn(),
  agentFind: vi.fn(),
  projectFind: vi.fn(),
  listRoleAssignments: vi.fn(),
  findClientsByIds: vi.fn(),
  readProfile: vi.fn(),
  personalOrganizations: vi.fn(),
  sendToClient: vi.fn(),
  assertClassified: vi.fn(),
  exportSubject: vi.fn(),
  recordModels: [] as string[],
  records: vi.fn(),
  sendToQueue: vi.fn(),
  recordAdminAction: vi.fn(),
  resource: {
    accountDataExportQueue: { url: 'https://sqs.example/account-data-export' } as { url?: string },
    websocket: { managementEndpoint: 'https://ws.example.com' },
  },
  failedReferences: vi.fn(),
  notebooks: [] as Array<{ id: string; name: string; chatHistory?: Array<{ images?: string[] }> }>,
}));

vi.mock('@bike4mind/server-utils/queueHandlers/utils', () => ({
  dispatchWithLogger: (fn: (...args: unknown[]) => unknown) => fn,
}));
vi.mock('sst', () => ({ Resource: h.resource }));
vi.mock('@bike4mind/server-utils/utils/sqs', () => ({ sendToQueue: h.sendToQueue }));
vi.mock('@bike4mind/server-utils/utils/adminAudit', () => ({
  systemAuditActor: (name: string) => ({ kind: 'system', scope: 'platform', name, wasAdmin: false }),
}));
vi.mock('@bike4mind/utils', () => ({
  secureParameters: (obj: unknown, schema: { parse: (value: unknown) => unknown }) => schema.parse(obj),
}));
vi.mock('@bike4mind/database', () => ({
  mongoose: {
    model: () => ({ find: () => ({ lean: h.personalOrganizations }) }),
    modelNames: () => ['User'],
  },
  userRepository: { findById: h.userFindById },
  adminAuditLogRepository: { append: vi.fn() },
  User: {
    findOneAndUpdate: (...args: unknown[]) => ({ lean: () => h.leaseClaim(...args) }),
    exists: h.leaseExists,
    updateOne: (filter: unknown, update: { $set?: unknown }) =>
      update.$set ? h.leaseRenew(filter, update) : h.leaseRelease(filter, update),
  },
  fabFileRepository: { find: h.fabFind },
  mementoRepository: { find: h.mementoFind },
  artifactRepository: { find: h.artifactFind },
  artifactContentRepository: { find: h.artifactContentFind },
  agentRepository: { find: h.agentFind },
  projectRepository: { find: h.projectFind },
  oauthClientRoleAssignmentRepository: { listByUser: h.listRoleAssignments },
  oauthClientRepository: { findByClientIds: h.findClientsByIds },
  sessionRepository: {},
  questRepository: {},
  toolRepository: {},
  memoryLedgerRepository: {},
  memoryPrincipalKeyRepository: {},
}));

vi.mock('@bike4mind/server-utils/dataSubject/subjectRecordExport', () => ({
  assertEveryModelClassified: h.assertClassified,
  SubjectRecordExport: class {
    async walkOrder() {
      return h.recordModels;
    }
    failedReferences(model: string) {
      return h.failedReferences(model) ?? [];
    }
    constructor(subject: unknown) {
      h.exportSubject(subject);
    }
    async *records(model: string) {
      yield* await h.records(model);
    }
  },
}));
vi.mock('@bike4mind/services', () => ({
  adminAuditService: { recordAdminAction: h.recordAdminAction },
  notebookExportService: {
    NotebookExportService: class {
      async *buildNotebooks() {
        for (const notebook of h.notebooks) yield { chatHistory: [], ...notebook };
      }
      async listNotebooks() {
        return h.notebooks.map(({ id, name }) => ({ id, name }));
      }
    },
  },
}));
vi.mock('@bike4mind/server-utils/utils/storage/index', () => ({
  getFilesStorage: () => ({
    getMetadata: h.getMetadata,
    getContent: h.getContent,
    uploadFile: h.uploadFile,
    deletePermanently: h.permanentDelete,
  }),
  getGeneratedImageStorage: () => ({ getMetadata: h.genMetadata, getContent: h.genContent }),
}));
vi.mock('@bike4mind/server-utils/dataSubject/storagePrefixes', () => ({
  listContributedStorageKeys: h.listOverlayKeys,
}));
vi.mock('@bike4mind/server-utils/memory/factCipher', () => ({ createKeyProvider: () => ({}) }));
vi.mock('@bike4mind/server-utils/memory/ledgerMemoryStore', () => ({
  createLedgerMemoryStore: () => ({ readProfile: h.readProfile }),
}));
vi.mock('@bike4mind/server-utils/utils/eventBus', () => ({ EmailEvents: { Send: { publish: h.publish } } }));
vi.mock('@bike4mind/server-utils/websocket/utils', () => ({ sendToClient: h.sendToClient }));
vi.mock('./accountDataExportCollections', () => ({
  accountArchiveAdapters: [
    {
      name: 'ToolModel',
      collect: async () => ({ records: Readable.from(['{"id":"tool-1"}\n']), count: () => 1 }),
    },
  ],
}));

import { ACCOUNT_DATA_EXPORT_TTL_MS } from '@bike4mind/server-utils/utils/accountDataExport';
import { ADMIN_DATA_EXPORT_GIVE_UP_MS } from '@bike4mind/server-utils/dataSubject/adminDataExports';
import {
  dispatch,
  LEASE_WAIT_DELAY_SECONDS,
  LEASE_WAITS_PER_REDELIVERY,
  MAX_FILE_BYTES,
  MAX_LEASE_WAITS,
} from './accountDataExport';
import { MAX_RECEIVE_COUNT, RUN_BUDGET_MS, VISIBILITY_TIMEOUT_SECONDS } from '../selfhost/registerRedrivenQueue';

const logger = { updateMetadata: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const FULL_BUDGET_MS = 15 * 60 * 1000;
let remainingMs: () => number = () => FULL_BUDGET_MS;
const context = { getRemainingTimeInMillis: () => remainingMs() } as Context;
const run = (body: unknown = { exportJobId: JOB_ID, userId: USER_ID }, receiveCount?: number) =>
  (dispatch as unknown as (event: SQSEvent, context: Context, logger: unknown) => Promise<void>)(
    {
      Records: [
        {
          body: JSON.stringify(body),
          ...(receiveCount !== undefined && { attributes: { ApproximateReceiveCount: String(receiveCount) } }),
        },
      ],
    } as SQSEvent,
    context,
    logger
  );

async function unzip(buffer: Buffer): Promise<Map<string, string>> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zf) => (err || !zf ? reject(err) : resolve(zf)))
  );
  const entries = new Map<string, string>();
  return new Promise((resolve, reject) => {
    zip.on('error', reject);
    zip.on('end', () => resolve(entries));
    zip.on('entry', (entry: yauzl.Entry) => {
      zip.openReadStream(entry, (err, stream) => {
        if (err || !stream) return reject(err);
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => {
          entries.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
          zip.readEntry();
        });
      });
    });
    zip.readEntry();
  });
}

const notFound = () => Object.assign(new Error('Not Found'), { name: 'NotFound' });

beforeEach(() => {
  vi.clearAllMocks();
  h.failedReferences.mockReset();
  h.leaseClaim.mockResolvedValue({ email: 'ada@example.com' });
  h.personalOrganizations.mockResolvedValue([]);
  h.leaseRenew.mockResolvedValue({ matchedCount: 1 });
  h.leaseExists.mockResolvedValue({ _id: USER_ID });
  process.env.APP_URL = 'https://app.example.com/';
  remainingMs = () => FULL_BUDGET_MS;
  h.uploaded = null;
  h.notebooks = [{ id: 'nb-1', name: 'Trip/plans' }];
  h.getMetadata.mockRejectedValue(notFound());
  h.uploadFile.mockImplementation(async (localPath: string) => {
    h.uploaded = await readFile(localPath);
  });
  h.getContent.mockImplementation(async () => Readable.from([Buffer.from('file-bytes')]));
  h.genMetadata.mockResolvedValue({ size: 9 });
  h.genContent.mockImplementation(async () => Readable.from([Buffer.from('image-png')]));
  h.userFindById.mockResolvedValue({
    id: USER_ID,
    name: 'Ada',
    username: 'ada',
    email: 'ada@example.com',
    password: 'hash-must-not-ship',
    mfa: { secret: 'mfa-must-not-ship' },
    createdAt: new Date('2025-01-01T00:00:00Z'),
  });
  h.fabFind.mockResolvedValue([
    {
      id: 'f1',
      fileName: 'notes.txt',
      fileSize: 10,
      mimeType: 'text/plain',
      filePath: 'u/notes.txt',
      moderationStatus: 'clean',
    },
    {
      id: 'f2',
      fileName: 'notes.txt',
      fileSize: 10,
      mimeType: 'text/plain',
      filePath: 'u/other.txt',
      moderationStatus: 'clean',
    },
    {
      id: 'f3',
      fileName: 'held.png',
      fileSize: 10,
      mimeType: 'image/png',
      filePath: 'u/held.png',
      moderationStatus: 'pending',
    },
  ]);
  h.mementoFind.mockResolvedValue([{ id: 'm1', summary: 'Likes tea', fullContent: 'Likes green tea' }]);
  h.readProfile.mockResolvedValue({
    beliefs: [
      { id: 'b1', fact: 'Lives in Paris', evidenceTier: 'stated', confidence: 0.9, embedding: [0.1] },
      { id: 'b2', fact: '[shredded]', shredded: true },
    ],
  });
  h.artifactFind.mockResolvedValue([{ id: 'artifact_1', title: 'Plan', type: 'markdown' }]);
  h.artifactContentFind.mockResolvedValue([{ artifactId: 'artifact_1', version: 2, content: '# Plan v2' }]);
  h.agentFind.mockResolvedValue([{ id: 'a1', name: 'Helper', description: 'Helps' }]);
  h.projectFind.mockResolvedValue([{ id: 'p1', name: 'Home', description: '' }]);
  h.listRoleAssignments.mockResolvedValue([]);
  h.findClientsByIds.mockResolvedValue(new Map());
  h.listOverlayKeys.mockResolvedValue([]);
});

describe('account data export worker', () => {
  it('builds the zip with every category and emails a link to the app page', async () => {
    await run();

    expect(h.uploadFile).toHaveBeenCalledWith(
      expect.any(String),
      KEY,
      { ContentType: 'application/zip' },
      expect.any(AbortSignal)
    );
    const entries = await unzip(h.uploaded!);
    expect([...entries.keys()].sort()).toEqual([
      'README.txt',
      'agents.json',
      'app-roles.json',
      'artifacts/artifact_1-Plan.json',
      'artifacts/index.json',
      'collections/ToolModel.jsonl',
      'files/f1-notes.txt',
      'files/f2-notes.txt',
      'files/index.json',
      'manifest.json',
      'memories.json',
      'notebooks/index.json',
      'notebooks/nb-1-Trip_plans.json',
      'profile.json',
      'projects.json',
    ]);

    const profile = entries.get('profile.json')!;
    expect(JSON.parse(profile)).toMatchObject({ id: USER_ID, email: 'ada@example.com' });
    expect(profile).not.toContain('must-not-ship');
    expect(entries.get('collections/ToolModel.jsonl')).toBe('{"id":"tool-1"}\n');
    const manifest = JSON.parse(entries.get('manifest.json')!);
    expect(manifest.completeness).toBe('partial');
    expect(manifest.collections).toContainEqual({
      name: 'ToolModel',
      path: 'collections/ToolModel.jsonl',
      count: 1,
      representation: 'metadata',
    });

    expect(entries.get('files/f1-notes.txt')).toBe('file-bytes');
    const index = JSON.parse(entries.get('files/index.json')!);
    expect(index.find((f: { id: string }) => f.id === 'f3')).toMatchObject({ omitted: 'moderation' });
    expect(index.find((f: { id: string }) => f.id === 'f3').path).toBeUndefined();

    const memories = JSON.parse(entries.get('memories.json')!);
    expect(memories.mementos[0]).toMatchObject({ summary: 'Likes tea' });
    expect(memories.beliefs).toEqual([{ id: 'b1', fact: 'Lives in Paris', evidenceTier: 'stated', confidence: 0.9 }]);
    expect(JSON.parse(entries.get('artifacts/artifact_1-Plan.json')!).content).toBe('# Plan v2');
    expect(JSON.parse(entries.get('artifacts/index.json')!)).toEqual([
      { id: 'artifact_1', title: 'Plan', type: 'markdown', path: 'artifacts/artifact_1-Plan.json' },
    ]);

    expect(h.fabFind).toHaveBeenCalledWith({ userId: USER_ID, deletedAt: null }, expect.anything());
    expect(h.artifactFind).toHaveBeenCalledWith({ userId: USER_ID, deletedAt: null }, expect.anything());

    expect(h.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'ada@example.com',
        body: expect.stringContaining(`https://app.example.com/account-data-export/${JOB_ID}`),
      })
    );
    expect(h.sendToClient).toHaveBeenCalledWith(USER_ID, 'https://ws.example.com', {
      action: 'account_data_export_ready',
      exportJobId: JOB_ID,
    });
  });

  describe('app roles', () => {
    const assignment = (clientId: string, role: string, assignedAt = new Date('2025-03-01T00:00:00Z')) => ({
      userId: USER_ID,
      clientId,
      role,
      assignedAt,
      assignedBy: 'admin-secret-id',
    });
    const client = (name: string, roles: Array<{ key: string; label: string }>) => ({ name, roles });

    it.each([
      ['self-service', { exportJobId: JOB_ID, userId: USER_ID }],
      ['admin', { exportJobId: JOB_ID, userId: USER_ID, requestedBy: 'admin-1' }],
    ])('lists roles by app name and label in a %s export', async (_mode, body) => {
      h.listRoleAssignments.mockResolvedValue([
        assignment('zeta-app', 'viewer'),
        assignment('alpha-app', 'editor'),
        assignment('alpha-app', 'admin'),
      ]);
      h.findClientsByIds.mockResolvedValue(
        new Map([
          ['zeta-app', client('Zeta', [{ key: 'viewer', label: 'Viewer' }])],
          [
            'alpha-app',
            client('Alpha', [
              { key: 'editor', label: 'Editor' },
              { key: 'admin', label: 'Administrator' },
            ]),
          ],
        ])
      );

      await run(body);

      expect(h.findClientsByIds).toHaveBeenCalledTimes(1);
      expect(h.findClientsByIds).toHaveBeenCalledWith(['zeta-app', 'alpha-app']);
      const entries = await unzip(h.uploaded!);
      const file = entries.get('app-roles.json')!;
      expect(JSON.parse(file)).toEqual({
        apps: [
          {
            clientName: 'Alpha',
            clientId: 'alpha-app',
            roles: [
              { key: 'admin', label: 'Administrator', assignedAt: '2025-03-01T00:00:00.000Z' },
              { key: 'editor', label: 'Editor', assignedAt: '2025-03-01T00:00:00.000Z' },
            ],
          },
          {
            clientName: 'Zeta',
            clientId: 'zeta-app',
            roles: [{ key: 'viewer', label: 'Viewer', assignedAt: '2025-03-01T00:00:00.000Z' }],
          },
        ],
      });
      expect(file).not.toContain('assignedBy');
      expect(file).not.toContain('admin-secret-id');
      expect(JSON.parse(entries.get('manifest.json')!).collections).toContainEqual({
        name: 'appRoles',
        path: 'app-roles.json',
        count: 3,
      });
      expect(entries.get('README.txt')).toContain('app-roles.json');
    });

    it('keeps a role whose app or role definition is gone, with null names', async () => {
      h.listRoleAssignments.mockResolvedValue([assignment('gone-app', 'owner'), assignment('live-app', 'retired')]);
      h.findClientsByIds.mockResolvedValue(
        new Map([['live-app', client('Live', [{ key: 'editor', label: 'Editor' }])]])
      );

      await run();

      const entries = await unzip(h.uploaded!);
      expect(JSON.parse(entries.get('app-roles.json')!).apps).toEqual([
        {
          clientName: 'Live',
          clientId: 'live-app',
          roles: [{ key: 'retired', label: null, assignedAt: '2025-03-01T00:00:00.000Z' }],
        },
        {
          clientName: null,
          clientId: 'gone-app',
          roles: [{ key: 'owner', label: null, assignedAt: '2025-03-01T00:00:00.000Z' }],
        },
      ]);
    });

    it('writes an empty list when the user holds no roles', async () => {
      await run();

      const entries = await unzip(h.uploaded!);
      expect(JSON.parse(entries.get('app-roles.json')!)).toEqual({ apps: [] });
      expect(JSON.parse(entries.get('manifest.json')!).collections).toContainEqual({
        name: 'appRoles',
        path: 'app-roles.json',
        count: 0,
      });
    });
  });

  describe('notebook images', () => {
    const chat = (...images: string[][]) => ({
      id: 'nb-1',
      name: 'Trip/plans',
      chatHistory: images.map(i => ({ images: i })),
    });
    const notebookImages = async () => {
      const entries = await unzip(h.uploaded!);
      const notebook = JSON.parse(entries.get('notebooks/nb-1-Trip_plans.json')!);
      return { entries, images: notebook.chatHistory.map((m: { images: unknown }) => m.images) };
    };

    it('copies a generated image under images/ once and references it by path', async () => {
      h.notebooks = [chat(['generated/a.png'], ['generated/a.png'])];

      await run();

      const { entries, images } = await notebookImages();
      const imagePaths = [...entries.keys()].filter(k => k.startsWith('images/'));
      expect(imagePaths).toHaveLength(1);
      expect(imagePaths[0]).toMatch(/^images\/[0-9a-f]{10}-a\.png$/);
      expect(entries.get(imagePaths[0])).toBe('image-png');
      expect(images).toEqual([[{ path: imagePaths[0] }], [{ path: imagePaths[0] }]]);
      expect(h.genContent).toHaveBeenCalledTimes(1);
    });

    it("references an image that is one of the user's files by file id without copying it", async () => {
      h.notebooks = [chat(['u/notes.txt'])];

      await run();

      const { entries, images } = await notebookImages();
      expect(images).toEqual([[{ fileId: 'f1' }]]);
      expect([...entries.keys()].some(k => k.startsWith('images/'))).toBe(false);
      expect(h.genContent).not.toHaveBeenCalled();
    });

    it('marks a generated image missing from storage as unavailable', async () => {
      h.genMetadata.mockRejectedValue(notFound());
      h.notebooks = [chat(['generated/gone.png'])];

      await run();

      const { entries, images } = await notebookImages();
      expect(images).toEqual([[{ key: 'generated/gone.png', omitted: 'unavailable' }]]);
      expect([...entries.keys()].some(k => k.startsWith('images/'))).toBe(false);
    });

    it('marks an image whose key the store rejects as unavailable and still ships the export', async () => {
      h.genMetadata.mockRejectedValue(Object.assign(new Error('Invalid key'), { name: 'InvalidObjectState' }));
      h.notebooks = [chat(['generated/../bad key.png'])];

      await run();

      expect((await notebookImages()).images).toEqual([[{ key: 'generated/../bad key.png', omitted: 'unavailable' }]]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ key: 'generated/../bad key.png', error: 'Invalid key' })
      );
      expect(h.uploadFile).toHaveBeenCalledOnce();
      expect(h.publish).toHaveBeenCalledOnce();
    });

    it('rethrows a transient network error so the job is retried', async () => {
      h.genMetadata.mockRejectedValue(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
      h.notebooks = [chat(['generated/a.png'])];

      await expect(run()).rejects.toThrow('reset');
      expect(h.publish).not.toHaveBeenCalled();
    });

    it('rejects a generated image stream failure rather than publishing a partial archive', async () => {
      h.notebooks = [chat(['generated/a.png'])];
      const source = new Readable({
        read() {
          this.push(Buffer.from('partial image'));
          this.destroy(new Error('Image checksum mismatch'));
        },
      });
      h.genContent.mockResolvedValue(source);

      await expect(run()).rejects.toThrow('Image checksum mismatch');

      expect(source.destroyed).toBe(true);
      expect(h.uploadFile).not.toHaveBeenCalled();
      expect(h.publish).not.toHaveBeenCalled();
    });

    it('marks an image over the shared byte budget as size_limit', async () => {
      h.genMetadata.mockResolvedValue({ size: MAX_FILE_BYTES + 1 });
      h.notebooks = [chat(['generated/big.png'])];

      await run();

      expect((await notebookImages()).images).toEqual([[{ key: 'generated/big.png', omitted: 'size_limit' }]]);
      expect(h.genContent).not.toHaveBeenCalled();
    });
  });

  it("lists the keys in the user's overlay folders without copying their bytes", async () => {
    const keys = [{ key: `overlay/custom/${USER_ID}/a.mp3`, size: 3, lastModified: '2026-01-01T00:00:00.000Z' }];
    h.listOverlayKeys.mockResolvedValue(keys);
    await run();
    const entries = await unzip(h.uploaded!);
    expect(h.listOverlayKeys).toHaveBeenCalledWith(USER_ID, expect.anything());
    expect(JSON.parse(entries.get('overlay-files/index.json')!)).toEqual(keys);
    expect([...entries.keys()].filter(name => name.startsWith('overlay-files/'))).toEqual(['overlay-files/index.json']);
  });

  it('marks the overlay file list unavailable, and still exports, when listing fails', async () => {
    h.listOverlayKeys.mockRejectedValue(new Error('s3 down'));
    await run();
    const entries = await unzip(h.uploaded!);
    expect(JSON.parse(entries.get('overlay-files/index.json')!)).toEqual({ omitted: 'unavailable' });
    expect(entries.has('profile.json')).toBe(true);
  });

  it('stops building notebooks on a low budget and lists the rest as omitted', async () => {
    // A full budget when the section starts, then seven minutes: past the notebook share, inside the file share.
    let calls = 0;
    remainingMs = () => (calls++ === 0 ? FULL_BUDGET_MS : 7 * 60 * 1000);
    h.notebooks = [
      { id: 'nb-1', name: 'Trip/plans' },
      { id: 'nb-2', name: 'Other' },
    ];

    await run();

    const entries = await unzip(h.uploaded!);
    expect([...entries.keys()].some(k => k.startsWith('notebooks/') && k !== 'notebooks/index.json')).toBe(false);
    expect(JSON.parse(entries.get('notebooks/index.json')!)).toEqual([
      { id: 'nb-1', name: 'Trip/plans', omitted: 'time_limit' },
      { id: 'nb-2', name: 'Other', omitted: 'time_limit' },
    ]);
    expect(entries.get('files/f1-notes.txt')).toBe('file-bytes');
    expect(h.uploadFile).toHaveBeenCalledOnce();
    expect(h.publish).toHaveBeenCalledOnce();
  });

  it('lists a file over the size limit as omitted without copying it', async () => {
    h.fabFind.mockResolvedValue([
      {
        id: 'big',
        fileName: 'huge.bin',
        fileSize: MAX_FILE_BYTES + 1,
        mimeType: 'application/octet-stream',
        filePath: 'u/huge.bin',
        moderationStatus: 'clean',
      },
    ]);

    await run();

    const entries = await unzip(h.uploaded!);
    const index = JSON.parse(entries.get('files/index.json')!);
    expect(index).toHaveLength(1);
    expect(index[0]).toMatchObject({ id: 'big', omitted: 'size_limit' });
    expect(index[0].path).toBeUndefined();
    expect(h.getContent).not.toHaveBeenCalled();
    expect(entries.has('files/big-huge.bin')).toBe(false);
  });

  it('still ships the zip and the email when the time budget is nearly spent', async () => {
    remainingMs = () => 4 * 60 * 1000;

    await run();

    const entries = await unzip(h.uploaded!);
    const files = JSON.parse(entries.get('files/index.json')!);
    expect(
      files.filter((f: { omitted?: string }) => f.omitted === 'time_limit').map((f: { id: string }) => f.id)
    ).toEqual(['f1', 'f2']);
    expect(h.getContent).not.toHaveBeenCalled();
    expect(JSON.parse(entries.get('artifacts/index.json')!)).toEqual([
      { id: 'artifact_1', title: 'Plan', type: 'markdown', omitted: 'time_limit' },
    ]);
    expect(entries.has('artifacts/artifact_1-Plan.json')).toBe(false);
    expect(entries.has('collections/ToolModel.jsonl')).toBe(false);
    expect(JSON.parse(entries.get('manifest.json')!).collections).toContainEqual({
      name: 'ToolModel',
      count: 0,
      representation: 'metadata',
      omitted: 'time_limit',
    });
    expect(h.uploadFile).toHaveBeenCalledOnce();
    expect(h.publish).toHaveBeenCalledOnce();
  });

  it('still completes and emails once when the websocket notification fails', async () => {
    h.sendToClient.mockRejectedValueOnce(new Error('gone'));

    await run();

    expect(h.publish).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      'Account data export: websocket notification failed',
      expect.objectContaining({ error: expect.any(Error) })
    );
  });

  it('only re-sends the email when the export already exists', async () => {
    h.getMetadata.mockResolvedValue({ lastModified: new Date() });

    await run();

    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.fabFind).not.toHaveBeenCalled();
    expect(h.publish).toHaveBeenCalledOnce();
  });

  it('rebuilds instead of re-sending when the existing export is older than the TTL', async () => {
    h.getMetadata.mockResolvedValue({ lastModified: new Date(Date.now() - ACCOUNT_DATA_EXPORT_TTL_MS - 60_000) });

    await run();

    expect(h.uploadFile).toHaveBeenCalledOnce();
    expect(h.publish).toHaveBeenCalledOnce();
  });

  it('counts the bytes actually streamed toward the cap, not the declared size', async () => {
    h.fabFind.mockResolvedValue([
      {
        id: 'a',
        fileName: 'a.bin',
        fileSize: 1,
        mimeType: 'text/plain',
        filePath: 'u/a.bin',
        moderationStatus: 'clean',
      },
      {
        id: 'b',
        fileName: 'b.bin',
        fileSize: MAX_FILE_BYTES - 5,
        mimeType: 'text/plain',
        filePath: 'u/b.bin',
        moderationStatus: 'clean',
      },
    ]);

    await run();

    const index = JSON.parse((await unzip(h.uploaded!)).get('files/index.json')!);
    expect(index.find((f: { id: string }) => f.id === 'a').path).toBeDefined();
    expect(index.find((f: { id: string }) => f.id === 'b')).toMatchObject({ omitted: 'size_limit' });
    expect(h.getContent).toHaveBeenCalledTimes(1);
  });

  it('rejects an uploaded file stream reset without an unhandled stream error', async () => {
    const source = new Readable({
      read() {
        this.destroy(Object.assign(new Error('Storage connection reset'), { code: 'ECONNRESET' }));
      },
    });
    h.getContent.mockResolvedValue(source);

    await expect(run()).rejects.toThrow('Storage connection reset');

    expect(source.destroyed).toBe(true);
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('retries rather than rebuilding when the existence check itself fails', async () => {
    h.getMetadata.mockRejectedValue(new Error('AccessDenied'));

    await expect(run()).rejects.toThrow('AccessDenied');
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('fails without emailing when a category cannot be read', async () => {
    h.readProfile.mockRejectedValue(new Error('key unavailable'));

    await expect(run()).rejects.toThrow('key unavailable');
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.leaseRelease).toHaveBeenCalledOnce();
  });

  it('skips an account that no longer exists', async () => {
    h.userFindById.mockResolvedValue(null);

    await run();

    expect(h.getMetadata).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.recordAdminAction).not.toHaveBeenCalled();
  });

  it('rejects a malformed job id', async () => {
    await expect(run({ exportJobId: '../x', userId: USER_ID })).rejects.toThrow();
    expect(h.userFindById).not.toHaveBeenCalled();
  });

  it('refuses overdue and already-purging accounts before acquiring an export lease', async () => {
    h.userFindById.mockResolvedValue({
      email: 'ada@example.com',
      deletion: { scheduledFor: new Date(Date.now() - 1) },
    });
    await run();
    expect(h.leaseClaim).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
    h.userFindById.mockResolvedValue({ email: 'ada@example.com', deletion: { purgeStartedAt: new Date() } });
    await run();
    expect(h.leaseClaim).not.toHaveBeenCalled();
    expect(h.permanentDelete).toHaveBeenCalledTimes(2);
    expect(h.permanentDelete).toHaveBeenCalledWith(KEY);
    expect(h.recordAdminAction).not.toHaveBeenCalled();
  });

  it('atomically excludes the purge and concurrent exports, then releases only its own lease', async () => {
    await run();
    const [filter, update] = h.leaseClaim.mock.calls[0];
    expect(filter).toMatchObject({ _id: USER_ID, 'deletion.purgeStartedAt': null, 'accountFilePurge.startedAt': null });
    expect(filter.$and).toEqual([
      {
        $or: [
          { 'accountFilePurge.leaseExpiresAt': null },
          { 'accountFilePurge.leaseExpiresAt': { $lte: expect.any(Date) } },
        ],
      },
      {
        $or: [
          { 'accountDataExportLease.expiresAt': null },
          { 'accountDataExportLease.expiresAt': { $lte: expect.any(Date) } },
        ],
      },
    ]);
    expect(update.$set.accountDataExportLease.id).toEqual(expect.any(String));
    expect(update.$set.accountDataExportLease.jobId).toBe(JOB_ID);
    expect(update.$set.accountDataExportLease.expiresAt.getTime()).toBeGreaterThan(Date.now() + 19 * 60 * 1000);
    expect(h.leaseRelease).toHaveBeenCalledWith(
      { _id: USER_ID, 'accountDataExportLease.id': update.$set.accountDataExportLease.id },
      { $unset: { accountDataExportLease: 1 } }
    );
  });

  it('rejects before upload and releases the lease if admission is lost while building', async () => {
    h.leaseExists.mockResolvedValue(null);
    await expect(run()).rejects.toThrow('lease lost');
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.leaseRelease).toHaveBeenCalledOnce();
  });

  it('erases a late upload permanently if the lease is lost after remote success', async () => {
    h.leaseExists.mockResolvedValueOnce({ _id: USER_ID }).mockResolvedValueOnce(null);
    await expect(run()).rejects.toThrow('lease lost after upload');
    expect(h.uploadFile).toHaveBeenCalledOnce();
    expect(h.permanentDelete).toHaveBeenCalledWith(KEY);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.leaseRelease).toHaveBeenCalledOnce();
  });

  describe('when another export holds the account lease', () => {
    beforeEach(() => {
      h.leaseClaim.mockResolvedValue(null);
      h.leaseExists.mockResolvedValue(null);
      h.sendToQueue.mockResolvedValue('message-id');
      h.resource.accountDataExportQueue = { url: 'https://sqs.example/account-data-export' };
    });

    it('re-sends the job with a delay and acks it, without touching the other lease', async () => {
      await expect(run()).resolves.toBeUndefined();
      expect(h.sendToQueue).toHaveBeenCalledOnce();
      expect(h.sendToQueue).toHaveBeenCalledWith(
        'https://sqs.example/account-data-export',
        { exportJobId: JOB_ID, userId: USER_ID, leaseWaits: 1 },
        LEASE_WAIT_DELAY_SECONDS
      );
      expect(LEASE_WAIT_DELAY_SECONDS).toBeGreaterThan(0);
      expect(h.leaseRelease).not.toHaveBeenCalled();
      expect(h.getMetadata).not.toHaveBeenCalled();
      expect(h.uploadFile).not.toHaveBeenCalled();
      expect(h.permanentDelete).not.toHaveBeenCalled();
    });

    it('keeps the requesting admin and counts the wait on an admin export', async () => {
      await run({ exportJobId: JOB_ID, userId: USER_ID, requestedBy: 'admin-1', leaseWaits: 3 });
      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.any(String),
        { exportJobId: JOB_ID, userId: USER_ID, requestedBy: 'admin-1', leaseWaits: 4 },
        LEASE_WAIT_DELAY_SECONDS
      );
    });

    it('re-sends a first delivery that reports its receive count', async () => {
      await expect(run({ exportJobId: JOB_ID, userId: USER_ID }, 1)).resolves.toBeUndefined();
      expect(h.sendToQueue).toHaveBeenCalledOnce();
    });

    it('re-sends a redelivery that finds another job holding the lease, charging its failed delivery', async () => {
      await expect(run({ exportJobId: JOB_ID, userId: USER_ID, leaseWaits: 2 }, 2)).resolves.toBeUndefined();
      expect(h.leaseExists).toHaveBeenCalledWith({ _id: USER_ID, 'accountDataExportLease.jobId': JOB_ID });
      expect(h.sendToQueue).toHaveBeenCalledWith(
        expect.any(String),
        { exportJobId: JOB_ID, userId: USER_ID, leaseWaits: 3 + LEASE_WAITS_PER_REDELIVERY },
        LEASE_WAIT_DELAY_SECONDS
      );
    });

    it('falls back to SQS retries when a redelivery would be charged past the wait cap', async () => {
      const leaseWaits = MAX_LEASE_WAITS - LEASE_WAITS_PER_REDELIVERY;
      await expect(run({ exportJobId: JOB_ID, userId: USER_ID, leaseWaits }, 2)).rejects.toThrow(
        'Another account data export'
      );
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });

    it('does not wait on a lease this job kept from an earlier failed attempt', async () => {
      h.leaseExists.mockResolvedValue({ _id: USER_ID });
      await expect(run({ exportJobId: JOB_ID, userId: USER_ID }, 2)).rejects.toThrow('An earlier attempt');
      await expect(run()).rejects.toThrow('An earlier attempt');
      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.leaseRelease).not.toHaveBeenCalled();
      expect(h.uploadFile).not.toHaveBeenCalled();
    });

    it('falls back to SQS retries at the wait cap', async () => {
      await expect(run({ exportJobId: JOB_ID, userId: USER_ID, leaseWaits: MAX_LEASE_WAITS })).rejects.toThrow(
        'Another account data export'
      );
      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.leaseRelease).not.toHaveBeenCalled();
    });

    it('falls back to SQS retries with no queue to re-send to', async () => {
      h.resource.accountDataExportQueue = {};
      await expect(run()).rejects.toThrow('Another account data export');
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });

    it('lets a failed re-send propagate so SQS redelivers the job', async () => {
      h.sendToQueue.mockRejectedValue(new Error('send failed'));
      await expect(run()).rejects.toThrow('send failed');
      expect(h.leaseRelease).not.toHaveBeenCalled();
    });

    it('skips a re-sent job whose account deletion became due while it waited', async () => {
      h.userFindById.mockResolvedValue({
        email: 'ada@example.com',
        deletion: { scheduledFor: new Date(Date.now() - 1) },
      });
      await run({ exportJobId: JOB_ID, userId: USER_ID, leaseWaits: 2 });
      expect(h.leaseClaim).not.toHaveBeenCalled();
      expect(h.sendToQueue).not.toHaveBeenCalled();
      expect(h.permanentDelete).toHaveBeenCalledWith(KEY);
    });

    it.each([0, -1, 1.5, MAX_LEASE_WAITS + 1, '2'])('rejects a malformed wait count %s', async leaseWaits => {
      await expect(run({ exportJobId: JOB_ID, userId: USER_ID, leaseWaits })).rejects.toThrow();
      expect(h.userFindById).not.toHaveBeenCalled();
      expect(h.sendToQueue).not.toHaveBeenCalled();
    });
  });

  it('renews the same unexpired account lease immediately before a hard-bounded upload', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await run();
      expect(h.leaseRenew).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: USER_ID,
          'deletion.purgeStartedAt': null,
          'accountDataExportLease.id': expect.any(String),
          'accountDataExportLease.expiresAt': { $gt: expect.any(Date) },
        }),
        { $set: { 'accountDataExportLease.expiresAt': expect.any(Date) } }
      );
      expect(h.leaseRenew.mock.invocationCallOrder[0]).toBeLessThan(h.uploadFile.mock.invocationCallOrder[0]);
      expect(timeout).toHaveBeenCalledWith(5 * 60 * 1000);
      expect(h.uploadFile.mock.calls[0][3]).toBeInstanceOf(AbortSignal);
    } finally {
      timeout.mockRestore();
    }
  });

  it('does not upload or email when atomic pre-upload lease renewal loses admission', async () => {
    h.leaseRenew.mockResolvedValue({ matchedCount: 0 });
    await expect(run()).rejects.toThrow('lease lost before upload');
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.leaseRelease).toHaveBeenCalledOnce();
  });

  it('does not start an upload after a cooperative self-host deadline has elapsed', async () => {
    remainingMs = () => 0;
    await expect(run()).rejects.toThrow('No remaining time');
    expect(h.leaseRenew).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('reconciles an ambiguous failed upload and retains the lease through its expiry', async () => {
    h.uploadFile.mockRejectedValueOnce(Object.assign(new Error('response lost'), { code: 'ECONNRESET' }));
    await expect(run()).rejects.toThrow('response lost');
    expect(h.permanentDelete).toHaveBeenCalledWith(KEY);
    expect(h.leaseRelease).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('preserves the original upload error and its fence when remote cleanup also fails', async () => {
    h.uploadFile.mockRejectedValueOnce(new Error('upload timeout'));
    h.permanentDelete.mockRejectedValueOnce(new Error('cleanup denied'));
    await expect(run()).rejects.toThrow('upload timeout');
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('ambiguous upload'),
      expect.objectContaining({ key: KEY, cleanupError: expect.any(Error) })
    );
    expect(h.leaseRelease).not.toHaveBeenCalled();
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('reconciles known remote output on redelivery after the account has been removed', async () => {
    h.userFindById.mockResolvedValue(null);
    await run();
    expect(h.permanentDelete).toHaveBeenCalledWith(KEY);
    expect(h.leaseClaim).not.toHaveBeenCalled();
  });

  it('reconciles known remote output when an irreversible purge wins atomic admission', async () => {
    h.leaseClaim.mockResolvedValue(null);
    h.userFindById
      .mockResolvedValueOnce({ email: 'ada@example.com' })
      .mockResolvedValueOnce({ deletion: { purgeStartedAt: new Date() } });
    await run();
    expect(h.permanentDelete).toHaveBeenCalledWith(KEY);
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.leaseRelease).not.toHaveBeenCalled();
  });

  describe('admin data subject export', () => {
    const ADMIN_KEY = `exports/account-data/${USER_ID}/admin/${JOB_ID}/data-subject-export.zip`;
    const runForAdmin = () => run({ exportJobId: JOB_ID, userId: USER_ID, requestedBy: 'admin-1' });

    beforeEach(() => {
      h.recordModels = ['User', 'Note', 'Team'];
      h.records.mockImplementation(async (model: string) =>
        model === 'Note'
          ? [
              { _id: 'n1', body: 'mine' },
              { _id: 'n2', body: 'also mine' },
            ]
          : []
      );
    });

    describe('skipped by the worker', () => {
      const skipEntry = (skipReason: string, displayName: string) => ({
        action: 'user.data_export.failed',
        actor: expect.objectContaining({ kind: 'system' }),
        target: { kind: 'user', id: USER_ID, displayName },
        summary: 'skipped a data subject export',
        context: { source: 'worker', route: 'queueHandlers/accountDataExport' },
        details: { exportJobId: JOB_ID, requestedBy: 'admin-1', skipReason },
      });

      it('records an account that is gone', async () => {
        h.userFindById.mockResolvedValue(null);
        await runForAdmin();
        expect(h.recordAdminAction).toHaveBeenCalledExactlyOnceWith(
          skipEntry('account_gone', USER_ID),
          expect.anything()
        );
        expect(h.permanentDelete).toHaveBeenCalledWith(ADMIN_KEY);
      });

      it('records an account whose deletion is due', async () => {
        h.userFindById.mockResolvedValue({ email: 'ada@example.com', deletion: { purgeStartedAt: new Date() } });
        await runForAdmin();
        expect(h.leaseClaim).not.toHaveBeenCalled();
        expect(h.recordAdminAction).toHaveBeenCalledExactlyOnceWith(
          skipEntry('deletion_due', 'ada@example.com'),
          expect.anything()
        );
        expect(h.permanentDelete).toHaveBeenCalledWith(ADMIN_KEY);
      });

      it('records a deletion that won admission over the export lease', async () => {
        h.leaseClaim.mockResolvedValue(null);
        h.userFindById
          .mockResolvedValueOnce({ email: 'ada@example.com' })
          .mockResolvedValueOnce({ email: 'ada@example.com', deletion: { purgeStartedAt: new Date() } });
        await runForAdmin();
        expect(h.sendToQueue).not.toHaveBeenCalled();
        expect(h.recordAdminAction).toHaveBeenCalledExactlyOnceWith(
          skipEntry('deletion_won_admission', 'ada@example.com'),
          expect.anything()
        );
        expect(h.permanentDelete).toHaveBeenCalledWith(ADMIN_KEY);
      });

      it('records an account that is gone by the time the lease claim fails', async () => {
        h.leaseClaim.mockResolvedValue(null);
        h.userFindById.mockResolvedValueOnce({ email: 'ada@example.com' }).mockResolvedValueOnce(null);
        await runForAdmin();
        expect(h.sendToQueue).not.toHaveBeenCalled();
        expect(h.recordAdminAction).toHaveBeenCalledExactlyOnceWith(
          skipEntry('account_gone', 'ada@example.com'),
          expect.anything()
        );
        expect(h.permanentDelete).toHaveBeenCalledWith(ADMIN_KEY);
      });
    });

    it('adds the registry records under its own key and emails no one', async () => {
      await runForAdmin();

      expect(h.uploadFile).toHaveBeenCalledWith(
        expect.any(String),
        ADMIN_KEY,
        { ContentType: 'application/zip' },
        expect.any(AbortSignal)
      );
      expect(h.assertClassified).toHaveBeenCalledWith(['User']);
      expect(h.exportSubject).toHaveBeenCalledWith({ userId: USER_ID, emails: ['ada@example.com'] });
      const entries = await unzip(h.uploaded!);
      expect(entries.get('records/Note.ndjson')).toBe('{"_id":"n1","body":"mine"}\n{"_id":"n2","body":"also mine"}\n');
      // A collection with no records is listed as searched but gets no file.
      expect(entries.has('records/Team.ndjson')).toBe(false);
      expect(JSON.parse(entries.get('records/index.json')!)).toEqual({
        collections: [
          { model: 'User', count: 0 },
          { model: 'Note', count: 2 },
          { model: 'Team', count: 0 },
        ],
      });
      expect(entries.get('README.txt')).toContain('records/');
      expect(entries.get('README.txt')).toContain('Made by an administrator');
      expect(entries.has('profile.json')).toBe(true);
      expect(h.publish).not.toHaveBeenCalled();
      expect(h.leaseRelease).toHaveBeenCalled();
    });

    it('leaves the records out of a self-serve export', async () => {
      await run();

      const entries = await unzip(h.uploaded!);
      expect([...entries.keys()].some(name => name.startsWith('records/'))).toBe(false);
      expect(entries.get('README.txt')).not.toContain('records/');
      expect(entries.get('README.txt')).not.toContain('Made by an administrator');
      expect(h.exportSubject).not.toHaveBeenCalled();
    });

    it('builds for an account with no email', async () => {
      h.userFindById.mockResolvedValue({ id: USER_ID, name: 'Ada', createdAt: new Date('2025-01-01T00:00:00Z') });

      await runForAdmin();

      expect(h.exportSubject).toHaveBeenCalledWith({ userId: USER_ID, emails: [] });
      expect(h.uploadFile).toHaveBeenCalledWith(expect.any(String), ADMIN_KEY, expect.anything(), expect.anything());
    });

    it('lists a failing collection as omitted and keeps the others', async () => {
      h.records.mockImplementation(async (model: string) => {
        if (model === 'Team') throw new Error('query exceeded maxTimeMS');
        return model === 'Note' ? [{ _id: 'n1' }] : [];
      });

      await runForAdmin();

      const entries = await unzip(h.uploaded!);
      expect(JSON.parse(entries.get('records/index.json')!).collections).toContainEqual({
        model: 'Team',
        count: 0,
        omitted: 'error',
      });
      expect(entries.get('records/Note.ndjson')).toBe('{"_id":"n1"}\n');
    });

    it('keeps a collection whose reference failed and lists the reference as incomplete', async () => {
      h.failedReferences.mockImplementation((model: string) =>
        model === 'Note' ? [{ path: 'editorIds', error: new Error('operation exceeded time limit') }] : []
      );

      await runForAdmin();

      const entries = await unzip(h.uploaded!);
      expect(entries.get('records/Note.ndjson')).toBe('{"_id":"n1","body":"mine"}\n{"_id":"n2","body":"also mine"}\n');
      expect(JSON.parse(entries.get('records/index.json')!).collections).toEqual([
        { model: 'User', count: 0 },
        { model: 'Note', count: 2, incompleteReferences: ['editorIds'] },
        { model: 'Team', count: 0 },
      ]);
      expect(entries.get('README.txt')).toContain('incompleteReferences');
    });

    it('lists the remaining collections as omitted once the time budget runs low', async () => {
      remainingMs = () => 60_000;

      await runForAdmin();

      expect(h.records).not.toHaveBeenCalled();
      const entries = await unzip(h.uploaded!);
      expect(JSON.parse(entries.get('records/index.json')!).collections).toEqual([
        { model: 'User', count: 0, omitted: 'time_limit' },
        { model: 'Note', count: 0, omitted: 'time_limit' },
        { model: 'Team', count: 0, omitted: 'time_limit' },
      ]);
    });

    it('writes the records within the shorter self-host run budget', async () => {
      remainingMs = () => 599_000;

      await runForAdmin();

      expect(h.records.mock.calls.map(([model]) => model)).toEqual(['User', 'Note', 'Team']);
      const entries = await unzip(h.uploaded!);
      expect(JSON.parse(entries.get('records/index.json')!).collections).toEqual([
        { model: 'User', count: 0 },
        { model: 'Note', count: 2 },
        { model: 'Team', count: 0 },
      ]);
    });

    it('stops a collection that runs past the records share and omits the rest', async () => {
      let left = 900_000;
      remainingMs = () => left;
      h.records.mockImplementation(async (model: string) => {
        if (model !== 'Note') return [];
        left = 100_000;
        return [{ _id: 'n1' }];
      });

      await runForAdmin();

      expect(h.records.mock.calls.map(([model]) => model)).toEqual(['User', 'Note']);
      const entries = await unzip(h.uploaded!);
      expect(entries.has('records/Note.ndjson')).toBe(false);
      expect(JSON.parse(entries.get('records/index.json')!).collections).toEqual([
        { model: 'User', count: 0 },
        { model: 'Note', count: 0, omitted: 'time_limit' },
        { model: 'Team', count: 0, omitted: 'time_limit' },
      ]);
    });

    it('refuses to build when a registered model is unclassified', async () => {
      h.assertClassified.mockImplementation(() => {
        throw new Error('Data subject export refused: unclassified models Mystery');
      });

      await expect(runForAdmin()).rejects.toThrow(/unclassified models Mystery/);
      expect(h.uploadFile).not.toHaveBeenCalled();
    });
  });
});

// The admin dialog shows an export as failed once ADMIN_DATA_EXPORT_GIVE_UP_MS passes, so that window must
// outlast the slowest job that can still succeed. A re-sent redelivery is charged its failed deliveries as
// lease waits, so a job is at most every lease-wait re-send, then every redelivery of one copy, then one full run.
describe('admin export give-up window', () => {
  const MINUTE = 60 * 1000;
  const QUEUES = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../infra/queues.ts'),
    'utf8'
  );
  const minutesIn = (block: string, field: string) => {
    const match = block.match(new RegExp(`${field}: '(\\d+) minutes'`));
    expect(match, field).not.toBeNull();
    return Number(match![1]) * MINUTE;
  };
  const latestSuccessMs = (receives: number, visibilityMs: number, runMs: number) =>
    MAX_LEASE_WAITS * LEASE_WAIT_DELAY_SECONDS * 1000 + (receives - 1) * visibilityMs + runMs;
  // Slack for the short runs that do each re-send and for queue delivery latency.
  const SLACK_MS = 5 * MINUTE;

  it('outlasts the slowest successful job on AWS', () => {
    const from = QUEUES.indexOf("new sst.aws.Queue('accountDataExportQueue'");
    const queue = QUEUES.slice(from, QUEUES.indexOf('});', from));
    const subscription = QUEUES.slice(
      QUEUES.indexOf('const accountDataExportQueueSubscription = subscribeUnlessPreview(')
    );
    // SST passes dlq.retry through as the redrive maxReceiveCount.
    const receives = Number(queue.match(/retry: (\d+)/)?.[1]);
    expect(receives).toBeGreaterThan(0);

    const latest = latestSuccessMs(receives, minutesIn(queue, 'visibilityTimeout'), minutesIn(subscription, 'timeout'));
    expect(latest).toBe(61 * MINUTE);
    expect(LEASE_WAITS_PER_REDELIVERY * LEASE_WAIT_DELAY_SECONDS * 1000).toBeGreaterThanOrEqual(
      minutesIn(queue, 'visibilityTimeout')
    );
    expect(ADMIN_DATA_EXPORT_GIVE_UP_MS).toBeGreaterThanOrEqual(latest + SLACK_MS);
  });

  // Not an upper bound: self-host run budgets are cooperative and the runner extends visibility while a
  // run is in flight, so a run past RUN_BUDGET_MS delays every later receive by its overrun.
  it('outlasts the slowest successful job on the self-host runner while each run keeps to its budget', () => {
    const latest = latestSuccessMs(MAX_RECEIVE_COUNT, VISIBILITY_TIMEOUT_SECONDS * 1000, RUN_BUDGET_MS);
    expect(latest).toBe(70 * MINUTE);
    expect(LEASE_WAITS_PER_REDELIVERY * LEASE_WAIT_DELAY_SECONDS * 1000).toBeGreaterThanOrEqual(
      VISIBILITY_TIMEOUT_SECONDS * 1000
    );
    expect(ADMIN_DATA_EXPORT_GIVE_UP_MS).toBeGreaterThanOrEqual(latest + SLACK_MS);
  });
});
