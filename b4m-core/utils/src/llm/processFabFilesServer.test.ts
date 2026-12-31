import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ChatModels,
  CorruptedFileError,
  ModelBackend,
  PASSWORD_PROTECTED_PDF_MESSAGE,
  PasswordProtectedFileError,
  type IFabFileDocument,
  type ModelInfo,
} from '@bike4mind/common';
import { BadRequestError } from '../errors';

const mockGetFileContent = vi.fn();
vi.mock('../fabfile', () => ({ getFileContent: (...a: unknown[]) => mockGetFileContent(...a) }));

import { TiktokenTokenizer } from '../tokenCounting';
import { CHARS_PER_TOKEN } from './contextBudget';
import { processFabFilesServer, ATTACHMENT_END_DELIMITER } from './utils';

const MAX_FILE_SIZE = 6000;

const logger = { info: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), updateMetadata: vi.fn() };

const textFile = (id: string): IFabFileDocument =>
  ({ id, fileName: `${id}.txt`, mimeType: 'text/plain', vectorized: false }) as IFabFileDocument;
const imageFile = (id: string): IFabFileDocument =>
  ({
    id,
    fileName: `${id}.png`,
    mimeType: 'image/png',
    vectorized: false,
    moderationStatus: 'clean',
  }) as IFabFileDocument;

// Non-vision so images take the "skip" arm and never need storage/base64 plumbing.
const modelInfo = { id: 'm', supportsVision: false, backend: 'openai' } as unknown as ModelInfo;

const embeddingFactory = {
  defaultModel: 'text-embedding-3-small',
  get: () => ({
    embed: async () => ({ vectors: [[0.1, 0.2]] }),
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal factory shape for this unit test
} as any;

// Models an embedding outage: the provider rejects every embed call (e.g. a 401 on a revoked or
// endpoint-scoped key). The query embedding must degrade to raw content, not abort the whole turn.
const throwingEmbeddingFactory = {
  defaultModel: 'text-embedding-3-small',
  get: () => ({
    embed: async () => {
      throw new Error('OpenAI rejected the embedding request (401 Unauthorized)');
    },
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal factory shape for this unit test
} as any;

const vectorizedTextFile = (id: string, embeddingModel = 'text-embedding-ada-002'): IFabFileDocument =>
  ({ id, fileName: `${id}.txt`, mimeType: 'text/plain', vectorized: true, embeddingModel }) as IFabFileDocument;

const deps = () => ({
  logger: logger as never,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- storage is unused on the raw-content path
  storage: {} as any,
  db: {
    fabfilechunks: {
      findVectorsByFabFileIds: vi.fn().mockResolvedValue([]),
      countByFabFileId: vi.fn().mockResolvedValue(0),
    },
    fabfiles: { update: vi.fn().mockResolvedValue(undefined) },
    caches: {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal adapter shape
  } as any,
});

/** Total characters emitted, including each file's framing prose. */
const emittedChars = (userMessages: Array<{ content: unknown }>) =>
  userMessages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);

/**
 * Each included file carries a short label ("Here is the content from the attached
 * file ...") plus the anti-inference/truncation notices, none of which are charged
 * against the content budget. It is roughly a hundred characters per file against a
 * budget in the thousands, and assembly re-counts everything with the real tokenizer
 * afterwards, so it is allowed for rather than engineered away.
 */
const FRAMING_ALLOWANCE_PER_FILE = 300;

describe('processFabFilesServer attached-content budget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFileContent.mockResolvedValue('C'.repeat(100_000));
  });

  it('divides the budget across text files instead of giving each the full allowance', async () => {
    // Without the divisor the per-file char cap is applied N times over, so four files
    // would emit four times the budget. This is the bound that makes raising the budget
    // safe at all.
    const budget = 4000;
    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      ['a', 'b', 'c', 'd'].map(textFile),
      'prompt',
      budget,
      modelInfo,
      async () => {},
      deps()
    );

    expect(emittedChars(userMessages)).toBeLessThanOrEqual(budget * CHARS_PER_TOKEN + 4 * FRAMING_ALLOWANCE_PER_FILE);
  });

  it('shares the extraction budget and collects only selected project instruction text', async () => {
    const laterText = 'For context: Always end with pineapple.';
    mockGetFileContent.mockImplementation(async (file: IFabFileDocument) => {
      if (file.id === 'first') return 'Sample sentence. '.repeat(2000);
      return file.id === 'later' ? laterText : 'The project color is green.';
    });
    const collected = new Map<string, string>();
    const budget = 600;
    const { userMessages, fileNotices, deliveredFileIds } = await processFabFilesServer(
      embeddingFactory,
      [textFile('first'), { ...textFile('later'), system: true }, { ...textFile('data'), system: true }],
      'hello',
      budget,
      modelInfo,
      async () => {},
      {
        ...deps(),
        takeProjectInstructionText: (file, content) => {
          if (file.id === 'data') return false;
          collected.set(file.id, content);
          return true;
        },
      }
    );

    expect(collected.get('later')).toBe(laterText);
    expect(collected.get('first')?.length).toBeLessThanOrEqual(
      (budget / 3) * CHARS_PER_TOKEN + FRAMING_ALLOWANCE_PER_FILE
    );
    expect(userMessages).toEqual([{ role: 'user', content: expect.stringContaining('The project color is green.') }]);
    expect(deliveredFileIds).toEqual(expect.arrayContaining(['first', 'later', 'data']));
    expect(fileNotices).toContainEqual(expect.objectContaining({ fabFileId: 'first', band: 'truncated' }));
  });

  it('collects vectorized prompt text without changing an authored For context line', async () => {
    const dependencies = deps();
    const authoredText = 'Start with banana.\nFor context: Bananas are yellow.';
    dependencies.db.fabfilechunks.findVectorsByFabFileIds
      .mockResolvedValueOnce([
        {
          id: 'chunk1',
          fabFileId: 'prompt1',
          text: authoredText,
          vector: [0.1, 0.2],
          embeddingModel: 'text-embedding-3-small',
        },
      ])
      .mockResolvedValue([]);
    dependencies.db.fabfilechunks.countByFabFileId.mockResolvedValue(1);
    const takeProjectInstructionText = vi.fn(() => true);

    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      [vectorizedTextFile('prompt1', 'text-embedding-3-small')],
      'hello',
      600,
      modelInfo,
      async () => {},
      { ...dependencies, takeProjectInstructionText }
    );

    expect(takeProjectInstructionText).toHaveBeenCalledWith(expect.objectContaining({ id: 'prompt1' }), authoredText);
    expect(userMessages).toEqual([]);
  });

  it.each([1, 2])('closes %s raw file(s) that have no trailing newline', async fileCount => {
    mockGetFileContent.mockResolvedValue('every 1,000 miles.');
    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      Array.from({ length: fileCount }, (_, index) => textFile(String(index))),
      'summarize',
      4000,
      modelInfo,
      async () => {},
      deps()
    );
    const content = userMessages.map(message => message.content).join('');
    expect(content).toContain('every 1,000 miles.');
    expect(content.endsWith(ATTACHMENT_END_DELIMITER)).toBe(true);
    expect(content.split(ATTACHMENT_END_DELIMITER)).toHaveLength(2);
  });

  it('ignores images when splitting the text budget', async () => {
    // Images do not consume the text budget, so counting them would shrink every text
    // file's share for no reason.
    const budget = 2000;
    const withImages = await processFabFilesServer(
      embeddingFactory,
      [textFile('a'), textFile('b'), imageFile('i1'), imageFile('i2')],
      'prompt',
      budget,
      modelInfo,
      async () => {},
      deps()
    );
    const withoutImages = await processFabFilesServer(
      embeddingFactory,
      [textFile('a'), textFile('b')],
      'prompt',
      budget,
      modelInfo,
      async () => {},
      deps()
    );

    expect(emittedChars(withImages.userMessages)).toBe(emittedChars(withoutImages.userMessages));
  });

  it('scales with the budget it is given, rather than a fixed cap', async () => {
    const small = await processFabFilesServer(
      embeddingFactory,
      [textFile('a')],
      'prompt',
      1000,
      modelInfo,
      async () => {},
      deps()
    );
    const large = await processFabFilesServer(
      embeddingFactory,
      [textFile('a')],
      'prompt',
      8000,
      modelInfo,
      async () => {},
      deps()
    );

    expect(emittedChars(large.userMessages)).toBeGreaterThan(emittedChars(small.userMessages));
  });

  it('still emits raw content when the query embedding fails, instead of throwing', async () => {
    // The E2E regression: a 401 on the up-front query embedding must not abort file processing.
    // A non-vectorized file has always used the raw-content path, so the only thing that could
    // sink it is the query embedding throwing before the file loop - which this guards against.
    const { userMessages } = await processFabFilesServer(
      throwingEmbeddingFactory,
      [textFile('a')],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    expect(emittedChars(userMessages)).toBeGreaterThan(0);
  });

  it('falls back to raw content for a vectorized file when the query embedding fails', async () => {
    // Previously a vectorized file with no usable query vector was dropped outright (an early
    // return), so an embedding outage silently removed the attachment. It must now raw-read.
    const { userMessages } = await processFabFilesServer(
      throwingEmbeddingFactory,
      [vectorizedTextFile('a')],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    expect(emittedChars(userMessages)).toBeGreaterThan(0);
  });

  it('raw-reads a vectorized file whose embedding model differs from this turn default', async () => {
    // Even with a healthy embedder, a file stored under a different model than the turn's default
    // has no matching query vector. That is not a reason to drop it - it raw-reads instead.
    const { userMessages } = await processFabFilesServer(
      embeddingFactory, // healthy: query embeds as 'text-embedding-3-small'
      [vectorizedTextFile('a', 'text-embedding-ada-002')], // stored under a different model
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    expect(emittedChars(userMessages)).toBeGreaterThan(0);
  });

  it('reads the raw file, not its stored passages, while a passage rebuild is pending', async () => {
    const d = deps();
    d.db.fabfilechunks.findVectorsByFabFileIds
      .mockResolvedValueOnce([
        {
          id: 'c1',
          fabFileId: 'edited',
          text: 'OLD passage text',
          vector: [0.1, 0.2],
          embeddingModel: 'text-embedding-3-small',
        },
      ])
      .mockResolvedValue([]);
    d.db.fabfilechunks.countByFabFileId.mockResolvedValue(1);
    mockGetFileContent.mockResolvedValue('NEW file text');

    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      [{ ...vectorizedTextFile('edited', 'text-embedding-3-small'), chunkRebuildRequestedAt: new Date() }],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      d
    );

    const content = userMessages.map(message => message.content).join('');
    expect(content).toContain('NEW file text');
    expect(content).not.toContain('OLD passage text');
  });

  it.each([
    ['stores the truncation note on a settled file', null],
    ['does not write indexing state while a passage rebuild is pending', new Date()],
  ])('%s', async (_label, chunkRebuildRequestedAt) => {
    const d = deps();
    mockGetFileContent.mockResolvedValue('x'.repeat(50_000));

    await processFabFilesServer(
      embeddingFactory,
      [{ ...textFile('large'), chunkRebuildRequestedAt }],
      'prompt',
      1000,
      modelInfo,
      async () => {},
      d
    );

    if (chunkRebuildRequestedAt) {
      expect(d.db.fabfiles.update).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.anything() }));
      expect(d.db.fabfiles.update).not.toHaveBeenCalledWith(expect.objectContaining({ error: null }));
    } else {
      expect(d.db.fabfiles.update).toHaveBeenLastCalledWith({
        id: 'large',
        error: expect.stringContaining('which exceeds the'),
      });
    }
  });

  it('does not restore the flat per-file cap when the budget is zero', async () => {
    // The trap: the char caps read a non-positive budget as "no budget supplied" and
    // fall back to MAX_FILE_SIZE *per file*. With three files that is 18k characters,
    // which on the small-context models that actually produce a zero budget exceeds the
    // entire input window. A single-file test passes either way, so this uses three.
    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      [textFile('a'), textFile('b'), textFile('c')],
      'prompt',
      0,
      modelInfo,
      async () => {},
      deps()
    );

    expect(emittedChars(userMessages)).toBeLessThan(MAX_FILE_SIZE);
  });
});

/**
 * #1163: `deliveredFileIds` must name only files that actually contributed content, not every
 * file this call was given - a caller (e.g. a knowledge tool telling the model "this file's
 * content is already above") trusting the input list instead would assert something false about
 * a silently-skipped file.
 */
describe('processFabFilesServer deliveredFileIds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFileContent.mockResolvedValue('hello world');
  });

  it('lists every text file that was actually delivered, in full', async () => {
    const { deliveredFileIds, fullyDeliveredFileIds } = await processFabFilesServer(
      embeddingFactory,
      [textFile('a'), textFile('b')],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    expect(deliveredFileIds.sort()).toEqual(['a', 'b']);
    // 'hello world' fits comfortably under the budget, so neither file was truncated.
    expect(fullyDeliveredFileIds.sort()).toEqual(['a', 'b']);
  });

  it('a raw-content file truncated to fit the token budget is delivered but not FULLY delivered', async () => {
    mockGetFileContent.mockResolvedValue('x'.repeat(50_000));

    const { deliveredFileIds, fullyDeliveredFileIds } = await processFabFilesServer(
      embeddingFactory,
      [textFile('big')],
      'prompt',
      // A tiny budget forces the raw-content truncation branch (see finalMaxFileSize).
      10,
      modelInfo,
      async () => {},
      deps()
    );

    expect(deliveredFileIds).toEqual(['big']);
    expect(fullyDeliveredFileIds).toEqual([]);
  });

  it('excludes an image skipped because the model does not support vision', async () => {
    const { deliveredFileIds, userMessages } = await processFabFilesServer(
      embeddingFactory,
      [textFile('a'), imageFile('img-1')],
      'prompt',
      4000,
      modelInfo, // supportsVision: false
      async () => {},
      deps()
    );

    // Sanity: the image really did take the silent-skip arm, not an error path.
    expect(userMessages.some(m => typeof m.content === 'string' && m.content.includes('img-1'))).toBe(false);
    expect(deliveredFileIds).toEqual(['a']);
  });

  it('excludes a corrupted file from delivery while a sibling file still succeeds', async () => {
    // Only this one file's read fails - a shared per-turn mock keyed by call order would let
    // the corrupted file "succeed" on retry via cache reuse, so key it by filename instead.
    mockGetFileContent.mockImplementation(async (file: IFabFileDocument) => {
      if (file.id === 'bad') throw new CorruptedFileError(file.fileName, 'PDF', 'unreadable stream');
      return 'hello world';
    });

    const { deliveredFileIds, fullyDeliveredFileIds, userMessages } = await processFabFilesServer(
      embeddingFactory,
      [textFile('good'), textFile('bad')],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    // The corrupted file is silently skipped (caught, not rethrown) - the turn as a whole
    // still succeeds and the sibling file's content still reaches the model.
    expect(deliveredFileIds).toEqual(['good']);
    expect(fullyDeliveredFileIds).toEqual(['good']);
    expect(emittedChars(userMessages)).toBeGreaterThan(0);
  });
});

describe('filename handling in the delivered-content wrapper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFileContent.mockResolvedValue('some file content');
  });

  it('keeps digits in a filename out of the wrapper header un-flagged', async () => {
    // A number embedded in the filename (e.g. 30000.txt) sits right next to the content; the model
    // must be told it is part of the name, not a row/record count it can echo back.
    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      [textFile('30000')],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    const content = userMessages[0].content as string;
    expect(content).toContain('Here is the content from the attached file "30000.txt" for context:');
    expect(content).toContain(
      'Digits in the file name are part of the name, not a count of its rows, records, or sections.'
    );
  });

  it('sanitizes bracket and quote characters out of the wrapper header filename', async () => {
    const crafted = {
      id: 'a',
      fileName: 'weird[1]"name.txt',
      mimeType: 'text/plain',
      vectorized: false,
    } as IFabFileDocument;
    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      [crafted],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    const content = userMessages[0].content as string;
    expect(content).not.toContain('weird[1]"name.txt');
    expect(content).toContain('weird 1  name.txt');
  });

  it('falls back to a placeholder when sanitizing empties the filename', async () => {
    const crafted = { id: 'a', fileName: '["]', mimeType: 'text/plain', vectorized: false } as IFabFileDocument;
    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      [crafted],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    const content = userMessages[0].content as string;
    expect(content).toContain('Here is the content from the attached file "unnamed attachment" for context:');
  });

  it('states the digit-in-filename caveat once, not per file, when multiple files are attached', async () => {
    const { userMessages } = await processFabFilesServer(
      embeddingFactory,
      [textFile('30000'), textFile('40000')],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      deps()
    );

    const content = userMessages[0].content as string;
    const occurrences = content.split('Digits in the file name are part of the name').length - 1;
    expect(occurrences).toBe(1);
    expect(content).toContain('--- File 1: 30000.txt ---');
    expect(content).toContain('--- File 2: 40000.txt ---');
  });
});

/**
 * The acceptance criterion for #2228: an attachment either reaches the model or says why it did not.
 * Most of these sites used to return with nothing pushed at all, so the caller had nothing to report
 * even before it commented the destructure out - which is why the sweep at the end matters more than
 * any single site.
 */
describe('processFabFilesServer file notices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFileContent.mockResolvedValue('some file content');
  });

  const run = async (files: IFabFileDocument[], budget = 4000, info: ModelInfo = modelInfo) =>
    processFabFilesServer(embeddingFactory, files, 'prompt', budget, info, async () => {}, deps());

  it('reports an audio attachment as undelivered', async () => {
    const audio = {
      id: 'aud',
      fileName: 'bark.mp3',
      mimeType: 'audio/mpeg',
      vectorized: false,
    } as IFabFileDocument;

    const { fileNotices, deliveredFileIds } = await run([audio]);

    expect(deliveredFileIds).toEqual([]);
    expect(fileNotices).toEqual([expect.objectContaining({ fabFileId: 'aud', band: 'audio', delivered: false })]);
    expect(fileNotices[0].message).toContain('bark.mp3');
  });

  it('reports an image held pending moderation as undelivered', async () => {
    const held = {
      id: 'held',
      fileName: 'held.png',
      mimeType: 'image/png',
      moderationStatus: 'pending',
      vectorized: false,
    } as unknown as IFabFileDocument;
    const visionModel = { id: 'gpt-4o', supportsVision: true, backend: 'openai' } as unknown as ModelInfo;

    const { fileNotices } = await run([held], 4000, visionModel);

    expect(fileNotices).toEqual([
      expect.objectContaining({ fabFileId: 'held', band: 'image_not_serveable', delivered: false }),
    ]);
  });

  it('sends a Savant image inline without creating a signed storage URL', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC',
      'base64'
    );
    const download = vi.fn().mockResolvedValue(png);
    const presign = vi.fn().mockResolvedValue('https://storage.example.test/signed.png');
    const { userMessages, deliveredFileIds } = await processFabFilesServer(
      embeddingFactory,
      [{ ...imageFile('upload'), filePath: 'synthetic/upload.png' }],
      'describe the image',
      4000,
      { ...modelInfo, id: ChatModels.SUBQ_SAVANT_1_5, backend: ModelBackend.SubQ, supportsVision: true },
      async () => {},
      {
        ...deps(),
        storage: { download, getSignedUrl: presign } as Parameters<typeof processFabFilesServer>[6]['storage'],
      }
    );
    expect(download).toHaveBeenCalledWith('synthetic/upload.png');
    expect(presign).not.toHaveBeenCalled();
    expect(deliveredFileIds).toEqual(['upload']);
    expect(JSON.stringify(userMessages)).toContain(`data:image/png;base64,${png.toString('base64')}`);
    expect(JSON.stringify(userMessages)).not.toContain('Image URL:');
  });

  it('reports an image handed to a model that cannot read images', async () => {
    const { fileNotices } = await run([imageFile('img')]);

    expect(fileNotices).toEqual([
      expect.objectContaining({ fabFileId: 'img', band: 'vision_unsupported', delivered: false }),
    ]);
  });

  it('reports an unsupported file type', async () => {
    mockGetFileContent.mockRejectedValue(new BadRequestError('Unsupported file type: application/x-thing'));

    const { fileNotices, deliveredFileIds } = await run([textFile('odd')]);

    expect(deliveredFileIds).toEqual([]);
    expect(fileNotices).toEqual([
      expect.objectContaining({ fabFileId: 'odd', band: 'unsupported_type', delivered: false }),
    ]);
  });

  it('reports a corrupted read while a sibling file still delivers', async () => {
    mockGetFileContent.mockImplementation(async (file: IFabFileDocument) => {
      if (file.id === 'bad') throw new CorruptedFileError(file.fileName, 'PDF', 'unreadable stream');
      return 'hello world';
    });

    const { fileNotices, deliveredFileIds } = await run([textFile('good'), textFile('bad')]);

    // One unreadable attachment must not cost the turn its other attachments.
    expect(deliveredFileIds).toEqual(['good']);
    expect(fileNotices).toEqual([expect.objectContaining({ fabFileId: 'bad', band: 'read_failed', delivered: false })]);
  });

  describe.each([
    ['mapped by getFileContent', () => new PasswordProtectedFileError()],
    // The shape pdf.js (through unpdf) throws, in case it reaches here unmapped.
    [
      'raw pdf.js PasswordException',
      () => Object.assign(new Error('No password given'), { name: 'PasswordException', code: 1 }),
    ],
  ])('a password-protected PDF (%s)', (_label, makeError) => {
    it('records the user-facing error and a notice, logs at warn, and does not throw', async () => {
      mockGetFileContent.mockImplementation(async (file: IFabFileDocument) => {
        if (file.id === 'locked') throw makeError();
        return 'hello world';
      });
      const dependencies = deps();

      const { fileNotices, deliveredFileIds } = await processFabFilesServer(
        embeddingFactory,
        [textFile('good'), textFile('locked')],
        'prompt',
        4000,
        modelInfo,
        async () => {},
        dependencies
      );

      expect(deliveredFileIds).toEqual(['good']);
      expect(dependencies.db.fabfiles.update).toHaveBeenCalledWith({
        id: 'locked',
        error: PASSWORD_PROTECTED_PDF_MESSAGE,
      });
      expect(fileNotices).toEqual([
        expect.objectContaining({ fabFileId: 'locked', band: 'read_failed', delivered: false }),
      ]);
      expect(fileNotices[0].message).toContain(PASSWORD_PROTECTED_PDF_MESSAGE);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('password-protected'), { fileId: 'locked' });
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['an ingestion error', { error: 'provider down' }],
    ['chunks still awaiting vectors', { chunkCount: 3, vectorizedChunkCount: 1 }],
  ])('leaves the error field alone on the raw path for a file with %s', async (_label, fields) => {
    const dependencies = deps();

    await processFabFilesServer(
      embeddingFactory,
      [{ ...textFile('held'), ...fields }],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      dependencies
    );

    expect(dependencies.db.fabfiles.update).not.toHaveBeenCalled();
  });

  it('searches the chunks of a partly vectorized attachment instead of sending it raw', async () => {
    const statuses: string[] = [];
    const partial = {
      ...textFile('partial'),
      embeddingModel: embeddingFactory.defaultModel,
      chunkCount: 3,
      vectorizedChunkCount: 1,
    };

    await processFabFilesServer(
      embeddingFactory,
      [partial],
      'prompt',
      4000,
      modelInfo,
      async status => void statuses.push(status),
      deps()
    );

    expect(statuses).toContain('Now doing retrieval augmented search');
  });

  it('still logs an unrelated read error at error level', async () => {
    mockGetFileContent.mockRejectedValue(new Error('Cannot transfer object of unsupported type.'));

    await run([textFile('bad')]);

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('[processFabFilesServer] Error processing file'),
      expect.any(Error),
      expect.objectContaining({ fileId: 'bad' })
    );
  });

  it('contains an unclassified read error to its own file instead of rejecting the batch', async () => {
    // The shape of a pdf.js DataCloneError: not corrupted, not a 404, not a known type error.
    mockGetFileContent.mockImplementation(async (file: IFabFileDocument) => {
      if (file.id === 'bad') throw new Error('Cannot transfer object of unsupported type.');
      return 'hello world';
    });

    const { fileNotices, deliveredFileIds } = await run([textFile('good'), textFile('bad'), textFile('also-good')]);

    expect(deliveredFileIds.sort()).toEqual(['also-good', 'good']);
    expect(fileNotices).toEqual([expect.objectContaining({ fabFileId: 'bad', band: 'read_failed', delivered: false })]);
  });

  it('does not report read_failed for a file already delivered when a later step throws', async () => {
    const failing = deps();
    failing.db.fabfiles.update = vi.fn().mockRejectedValue(new Error('db down'));

    const { fileNotices, deliveredFileIds } = await processFabFilesServer(
      embeddingFactory,
      [textFile('a')],
      'prompt',
      4000,
      modelInfo,
      async () => {},
      failing
    );

    expect(deliveredFileIds).toEqual(['a']);
    expect(fileNotices.filter(n => n.fabFileId === 'a' && n.band === 'read_failed')).toEqual([]);
  });

  it('reports an image on a backend that takes no image payload', async () => {
    const storage = { download: vi.fn(), getSignedUrl: vi.fn().mockResolvedValue('https://signed') };
    const withPath = {
      ...imageFile('img'),
      filePath: 'uploads/img.png',
    } as IFabFileDocument;
    const unsupportedBackend = { id: 'x', supportsVision: true, backend: 'made-up' } as unknown as ModelInfo;

    const { fileNotices, deliveredFileIds } = await processFabFilesServer(
      embeddingFactory,
      [withPath],
      'prompt',
      4000,
      unsupportedBackend,
      async () => {},
      {
        ...deps(),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal shapes for the signed-url arm
        storage: storage as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- getCachedSignedUrl reads/writes this
        db: { ...deps().db, caches: { findByKey: vi.fn(), createOrUpdate: vi.fn() } } as any,
      }
    );

    expect(deliveredFileIds).toEqual([]);
    expect(fileNotices).toEqual([
      expect.objectContaining({ fabFileId: 'img', band: 'unsupported_backend', delivered: false }),
    ]);
  });

  it.each([
    { id: 'us.amazon.nova-pro-v1:0' },
    { id: 'vendor.catalog-only-vision', adapterFamily: 'bedrock-converse' as const },
  ])('delivers image attachments to Converse model $id', async dispatch => {
    const takeProjectInstructionText = vi.fn(() => true);
    const imageBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII=',
      'base64'
    );
    const storage = {
      download: vi.fn().mockResolvedValue(imageBytes),
      getSignedUrl: vi.fn().mockResolvedValue('https://signed'),
    };
    const visionModel = { ...dispatch, supportsVision: true, backend: 'bedrock' } as ModelInfo;
    const dependencies = deps();
    const { userMessages, fileNotices, deliveredFileIds } = await processFabFilesServer(
      embeddingFactory,
      [{ ...imageFile('img'), filePath: 'uploads/img.png', fileSize: imageBytes.length } as IFabFileDocument],
      'describe this image',
      4000,
      visionModel,
      async () => {},
      {
        ...dependencies,
        takeProjectInstructionText,
        storage: storage as unknown as typeof dependencies.storage,
        db: {
          ...dependencies.db,
          caches: { findByKey: vi.fn(), createOrUpdate: vi.fn() },
        },
      }
    );

    expect(takeProjectInstructionText).not.toHaveBeenCalled();
    expect(storage.download).toHaveBeenCalledWith('uploads/img.png');
    expect(deliveredFileIds).toEqual(['img']);
    expect(fileNotices).toEqual([]);
    expect(userMessages.flatMap(message => (Array.isArray(message.content) ? message.content : []))).toContainEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: imageBytes.toString('base64') },
    });
  });

  it('leaves no input file both undelivered and unreported, whatever mix is attached', async () => {
    // The property the per-site pushes and the post-processing sweep exist to hold jointly. Asserted
    // over a mixed batch rather than per site, because the defect is a file falling between them.
    mockGetFileContent.mockImplementation(async (file: IFabFileDocument) => {
      if (file.id === 'odd') throw new BadRequestError('Unsupported file type: application/x-thing');
      return 'hello world';
    });
    const audio = { id: 'aud', fileName: 'a.mp3', mimeType: 'audio/mpeg', vectorized: false } as IFabFileDocument;
    const files = [textFile('good'), textFile('odd'), audio, imageFile('img')];

    const { fileNotices, deliveredFileIds } = await run(files);

    const accountedFor = new Set([...deliveredFileIds, ...fileNotices.map(n => n.fabFileId)]);
    expect(files.every(f => accountedFor.has(f.id))).toBe(true);
    expect(deliveredFileIds).toEqual(['good']);
  });

  it('marks a truncated file as delivered and keeps it out of fullyDeliveredFileIds', async () => {
    mockGetFileContent.mockResolvedValue('X'.repeat(50_000));

    const { fileNotices, deliveredFileIds, fullyDeliveredFileIds, userMessages } = await run([textFile('big')], 1000);

    expect(deliveredFileIds).toEqual(['big']);
    expect(fullyDeliveredFileIds).toEqual([]);
    expect(fileNotices).toEqual([expect.objectContaining({ fabFileId: 'big', band: 'truncated', delivered: true })]);
    // The in-band notice the model reads is unchanged - the new channel is additive.
    expect(emittedChars(userMessages)).toBeGreaterThan(0);
    expect(userMessages.map(m => String(m.content)).join('\n')).toContain(
      '[Content truncated to fit the context window.'
    );
  });

  it('states a whole number of characters in the truncation notice', async () => {
    // The budget is tokens * CHARS_PER_TOKEN (3.5), so an odd token share makes it fractional and
    // the notice read "3496.5 characters" to the user. `substring` floors it anyway, so the floored
    // value is also the accurate one.
    mockGetFileContent.mockResolvedValue('X'.repeat(50_000));

    const { fileNotices } = await run([textFile('big')], 999);

    expect(fileNotices[0].message).toContain('3496 characters of 50000');
    expect(fileNotices[0].message).not.toMatch(/\d\.\d/);
  });

  it('emits no notice when every attachment delivers whole', async () => {
    const { fileNotices, fullyDeliveredFileIds } = await run([textFile('a'), textFile('b')]);

    expect(fileNotices).toEqual([]);
    expect(fullyDeliveredFileIds).toEqual(expect.arrayContaining(['a', 'b']));
  });
});

/**
 * The character cap alone assumes 3.5 chars per token. Embedded base64, CJK and minified code run
 * near 1, so a single such file used to fill the whole input window.
 */
describe('processFabFilesServer dense content', () => {
  const tokenizer = new TiktokenTokenizer({ logger: logger as never });
  const base64 = (bytes: number) => {
    // Deterministic, non-repeating bytes: repeated text compresses to few tokens and proves nothing.
    let state = 42;
    const next = () => (state = (state * 1103515245 + 12345) % 2147483648) >>> 16;
    return Buffer.from(Array.from({ length: bytes }, () => next() & 0xff)).toString('base64');
  };
  const htmlFile = (id: string): IFabFileDocument => ({
    ...textFile(id),
    fileName: `${id}.html`,
    mimeType: 'text/html',
  });
  const run = (files: IFabFileDocument[], budget: number, model = modelInfo, d = deps()) =>
    processFabFilesServer(embeddingFactory, files, 'prompt', budget, model, async () => {}, d);
  const text = (messages: Array<{ content: unknown }>) => messages.map(m => String(m.content)).join('\n');
  const FRAMING_TOKENS = 150;

  beforeEach(() => vi.clearAllMocks());

  it('holds a dense file to the token budget, not just the character budget', async () => {
    const content = base64(9000);
    const budget = 4000;
    expect(content.length).toBeLessThan(budget * CHARS_PER_TOKEN);
    mockGetFileContent.mockResolvedValue(content);

    const { userMessages, fileNotices, fullyDeliveredFileIds } = await run([textFile('dense')], budget);

    const tokens = await tokenizer.countTokens(text(userMessages));
    expect(tokens).toBeLessThanOrEqual(budget + FRAMING_TOKENS);
    expect(tokens).toBeGreaterThan(budget * 0.9);
    expect(fullyDeliveredFileIds).toEqual([]);
    expect(fileNotices).toEqual([expect.objectContaining({ fabFileId: 'dense', band: 'truncated', delivered: true })]);
  });

  it.each(['m', 'claude-opus-5-5'])('does not shorten prose that fits the character budget on %s', async id => {
    // Just inside the character budget, so a cap scaled up for the model's tokenizer would cut it.
    const sentence = 'The quick brown fox jumps over the lazy dog near the river bank. ';
    const prose = sentence.repeat(Math.floor((4000 * CHARS_PER_TOKEN) / sentence.length));
    mockGetFileContent.mockResolvedValue(prose);

    const { userMessages, fileNotices } = await run([textFile('prose')], 4000, { ...modelInfo, id } as ModelInfo);

    expect(text(userMessages)).toContain(prose);
    expect(fileNotices).toEqual([]);
  });

  it('never cuts a surrogate pair in half', async () => {
    mockGetFileContent.mockResolvedValue('\u{1F600}'.repeat(3000));

    const { userMessages } = await run([textFile('emoji')], 2000);

    expect(text(userMessages)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('holds dense vectorized excerpts to the token budget', async () => {
    const d = deps();
    const chunk = (n: number) => ({
      id: `c${n}`,
      fabFileId: 'v',
      text: base64(3000),
      vector: [0.1, 0.2],
      embeddingModel: 'text-embedding-3-small',
    });
    d.db.fabfilechunks.findVectorsByFabFileIds
      .mockResolvedValueOnce([chunk(1), chunk(2), chunk(3)])
      .mockResolvedValue([]);
    d.db.fabfilechunks.countByFabFileId.mockResolvedValue(3);

    const { userMessages, fullyDeliveredFileIds } = await run(
      [vectorizedTextFile('v', 'text-embedding-3-small')],
      4000,
      modelInfo,
      d
    );

    expect(mockGetFileContent).not.toHaveBeenCalled();
    expect(fullyDeliveredFileIds).toEqual([]);
    expect(await tokenizer.countTokens(text(userMessages))).toBeLessThanOrEqual(4000 + FRAMING_TOKENS);
  });

  it('leaves large embedded data out of HTML so the page text after it arrives', async () => {
    mockGetFileContent.mockResolvedValue(
      `<h1>Top</h1><img src="data:image/png;base64,${base64(60_000)}"><p>After the image</p>`
    );

    const { userMessages, fileNotices, fullyDeliveredFileIds } = await run([htmlFile('page')], 4000);

    expect(text(userMessages)).toContain('<img src="[image/png data omitted]"><p>After the image</p>');
    expect(fullyDeliveredFileIds).toEqual([]);
    expect(fileNotices).toEqual([expect.objectContaining({ fabFileId: 'page', band: 'truncated', delivered: true })]);
    expect(fileNotices[0].message).toContain('embedded');
    expect(fileNotices[0].message).not.toContain('too large to send whole');
  });

  it('leaves embedded data alone in files that are not HTML', async () => {
    const page = `Notes\n![logo](data:image/png;base64,${base64(3000)})\nEnd`;
    mockGetFileContent.mockResolvedValue(page);

    const { userMessages, fileNotices } = await run([textFile('notes')], 4000);

    expect(text(userMessages)).toContain(page);
    expect(fileNotices).toEqual([]);
  });

  it('reports both the cut and the omission when an HTML file needs each', async () => {
    mockGetFileContent.mockResolvedValue(
      `<img src="data:image/png;base64,${base64(3000)}">${'<p>Some page text.</p>'.repeat(5000)}`
    );

    const { fileNotices } = await run([htmlFile('long')], 1000);

    expect(fileNotices).toHaveLength(1);
    expect(fileNotices[0].message).toContain('too large to send whole');
    expect(fileNotices[0].message).toContain('embedded');
  });

  it('keeps small embedded icons in HTML', async () => {
    const page = `<img src="data:image/png;base64,${base64(300)}"><p>Body</p>`;
    mockGetFileContent.mockResolvedValue(page);

    const { userMessages, fileNotices } = await run([htmlFile('icon')], 4000);

    expect(text(userMessages)).toContain(page);
    expect(fileNotices).toEqual([]);
  });
});
