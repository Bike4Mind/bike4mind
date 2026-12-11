import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { PRODUCT_BRAND_FILE_PATH, type StudioCompositionResponse } from '@bike4mind/common';
import type { ChatAutomaticOrigin, ChatSessionSummary, CreateCodeSessionResult } from '@shared/chat';
import type { MarketingState } from '@shared/marketing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutomaticTurnSettlement } from '../ChatService';
import { ProductionsError } from '../productions/ProductionsClient';
import { RUN_FOLDER_RETENTION_MS, RUN_INTERVAL_MS, RUN_WALL_CLOCK_MS } from './caps';
import { commandSetFor, commandSetHash } from './commandSet';
import {
  FINISHED_TURN_GRACE_MS,
  FOLLOW_UP_TICK_MS,
  MarketingRunner,
  storedProductName,
  type MarketingConnection,
} from './MarketingRunner';
import { MarketingStore, marketingStatePath, productIdFor } from './MarketingStore';
import { discoverProducts } from './products';
import { Toolchain, type ExecFn } from './toolchain';

const SHA_NEW = 'c'.repeat(40);
const SHA_OLD = 'b'.repeat(40);
const SHA_CURSOR = 'a'.repeat(40);
const PRODUCTION_ID = '0123456789abcdef01234567';

function brandText(name: string, start = 'pnpm dev'): string {
  return `---
name: ${name}
tagline: Notes that keep up
url: https://acme-notes.example.com
audience: Busy teams
tone: Friendly
voice:
  voiceId: voice_test_1
colors:
  primary: "#112233"
typography:
  headline: Inter
logo: public/logo.svg
features:
  - name: Quick capture
    oneLiner: Save a note in one keystroke
run:
  start: ${start}
  url: http://localhost:4100
login:
  kind: none
seed:
  command: pnpm seed:demo
---
Write like a colleague.
`;
}

async function writeBrand(root: string, text: string): Promise<void> {
  const file = join(root, PRODUCT_BRAND_FILE_PATH);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const healthyExec: ExecFn = async (file, args) => {
  const stdout =
    file === 'node'
      ? 'v22.3.0'
      : file === 'npx' && args.includes('doctor')
        ? JSON.stringify({ ok: true, checks: [] })
        : 'ffmpeg version 7.0';
  return { stdout, stderr: '', code: 0 };
};

function production(overrides: Partial<StudioCompositionResponse> = {}): StudioCompositionResponse {
  return {
    id: PRODUCTION_ID,
    title: 'Pin your notes!',
    template: 'product_story',
    source: {
      kind: 'repo',
      product: 'Acme Notes',
      commitSha: SHA_NEW,
      angle: 'launch_clip',
      footage: 'real',
      runId: 'earlier-run',
    },
    review: { status: 'needs_review' },
    deliverables: [
      { aspectRatio: '9:16', fileId: 'f'.repeat(24), posterFileId: 'e'.repeat(24), durationMs: 20_000 },
      { aspectRatio: '16:9', fileId: 'd'.repeat(24), posterFileId: 'c'.repeat(24), durationMs: 20_000 },
    ],
    socialCopy: { x: 'Pin it.', linkedin: 'Pinned notes are here.' },
    ...overrides,
  } as StudioCompositionResponse;
}

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(16)]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);

describe('MarketingRunner', () => {
  let base: string;
  let userData: string;
  let downloads: string;
  let notes: string;
  let tasks: string;
  let trusted: string[];
  let store: MarketingStore;
  let sessions: number;
  let chat: {
    createCodeSession: ReturnType<typeof vi.fn>;
    startAutomaticTurn: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    setApprovalMode: ReturnType<typeof vi.fn>;
    deleteSession: ReturnType<typeof vi.fn>;
  };
  let background: { killSession: ReturnType<typeof vi.fn<(sessionId: string) => Promise<void>>> };
  let browser: { closeSession: ReturnType<typeof vi.fn<(sessionId: string) => Promise<void>>> };
  let signedIn: boolean;
  let connection: {
    files: { upload: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
    productions: {
      create: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
      get: ReturnType<typeof vi.fn>;
      list: ReturnType<typeof vi.fn>;
    };
    media: Record<
      | 'synthesizeSpeech'
      | 'openVideoDownload'
      | 'listMusicModels'
      | 'createMusicGeneration'
      | 'getMusicGeneration'
      | 'cancelMusicGeneration'
      | 'fetchGenerated',
      ReturnType<typeof vi.fn>
    >;
  };
  let reveal: ReturnType<typeof vi.fn<(path: string) => void>>;
  let openPath: ReturnType<typeof vi.fn<(path: string) => Promise<string>>>;
  let setTimer: ReturnType<typeof vi.fn>;
  let states: MarketingState[];
  let runner: MarketingRunner;

  const idOf = (root: string) => productIdFor(root);

  function makeRunner(): MarketingRunner {
    return new MarketingRunner({
      store,
      chat: chat as unknown as ConstructorParameters<typeof MarketingRunner>[0]['chat'],
      background,
      browser,
      discover: () => discoverProducts({ list: async () => trusted }, store),
      toolchain: new Toolchain(healthyExec, () => '/usr/bin'),
      exec: healthyExec,
      runFolderRoot: join(userData, 'marketing'),
      downloadsDirectory: () => downloads,
      reveal,
      openPath,
      now: () => new Date(),
      setTimer: setTimer as unknown as typeof setTimeout,
      clearTimer: clearTimeout,
      onState: state => states.push(state),
      connection: () => (signedIn ? (connection as unknown as MarketingConnection) : null),
      logger: { warn: vi.fn() },
    });
  }

  /** Enabled and approved, as the Products panel would leave it. */
  async function ready(root: string): Promise<string> {
    const id = idOf(root);
    await runner.setProductEnabled(id, true);
    await runner.approveCommands(id, await shownHash(id));
    return id;
  }

  /** The hash of the command lines the Products panel shows for this product right now. */
  const shownHash = async (id: string): Promise<string> => commandSetHash(await runner.commandsFor(id));

  const lastSession = (): string => `session-${sessions}`;
  const lastTurn = () => chat.startAutomaticTurn.mock.calls.at(-1) as [string, string, ChatAutomaticOrigin];
  const isIdle = async () => (await runner.state()).activeRun === null;
  const settle = () => vi.waitFor(async () => expect(await isIdle()).toBe(true));
  /** Ends the run session's automatic turn as ChatService would, through the callback the runner gave it. */
  const finishTurn = (sessionId = lastSession(), settlement: AutomaticTurnSettlement = { outcome: 'completed' }) => {
    const call = chat.startAutomaticTurn.mock.calls.findLast(([id]) => id === sessionId);
    const onSettled = call?.[3] as ((settlement: AutomaticTurnSettlement) => void) | undefined;
    if (!onSettled) throw new Error(`no automatic turn for ${sessionId}`);
    onSettled(settlement);
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.now() });
    base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-marketing-runner-')));
    userData = join(base, 'userData');
    downloads = join(base, 'Downloads');
    notes = join(base, 'acme-notes');
    tasks = join(base, 'acme-tasks');
    await writeBrand(notes, brandText('Acme Notes'));
    await writeBrand(tasks, brandText('Acme Tasks'));
    trusted = [notes, tasks];
    store = new MarketingStore(marketingStatePath(userData));
    await store.load();
    await store.setExperiment(true);
    sessions = 0;
    chat = {
      createCodeSession: vi.fn(async (): Promise<CreateCodeSessionResult> => {
        sessions += 1;
        return { ok: true, session: { id: `session-${sessions}` } as ChatSessionSummary };
      }),
      startAutomaticTurn: vi.fn(async () => ({ ok: true })),
      stop: vi.fn(),
      setApprovalMode: vi.fn(async () => null),
      deleteSession: vi.fn(async () => undefined),
    };
    background = { killSession: vi.fn(async (_sessionId: string) => undefined) };
    browser = { closeSession: vi.fn(async (_sessionId: string) => undefined) };
    signedIn = true;
    connection = {
      files: { upload: vi.fn(), get: vi.fn() },
      productions: {
        create: vi.fn(),
        update: vi.fn(async () => production()),
        get: vi.fn(),
        list: vi.fn(async () => []),
      },
      media: {
        synthesizeSpeech: vi.fn(),
        openVideoDownload: vi.fn(),
        listMusicModels: vi.fn(),
        createMusicGeneration: vi.fn(),
        getMusicGeneration: vi.fn(),
        cancelMusicGeneration: vi.fn(),
        fetchGenerated: vi.fn(),
      },
    };
    reveal = vi.fn((_path: string) => undefined);
    openPath = vi.fn(async (_path: string) => '');
    setTimer = vi.fn((callback: () => void, ms: number) => setTimeout(callback, ms));
    states = [];
    runner = makeRunner();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('openBrandFile', () => {
    it('opens the brand file of a verified product', async () => {
      const result = await runner.openBrandFile(idOf(notes));
      expect(result).toEqual({ ok: true });
      expect(openPath).toHaveBeenCalledWith(join(notes, PRODUCT_BRAND_FILE_PATH));
    });

    it('refuses when the brand file has been deleted, and opens nothing', async () => {
      await rm(join(notes, PRODUCT_BRAND_FILE_PATH));
      const result = await runner.openBrandFile(idOf(notes));
      // Discovery needs the brand file, so a deleted one makes the product untrusted before the open step.
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('no longer a trusted project') });
      expect(openPath).not.toHaveBeenCalled();
    });

    it.each([
      ['a link to a file outside the product folder', 'outside.md', false],
      ['a link to a script inside the product folder', 'scripts/launch.command', true],
      ['a link to another markdown file inside the product folder', 'README.md', true],
    ])('refuses a brand file that is %s, and opens nothing', async (_name, target, inside) => {
      const targetPath = inside ? join(notes, target) : join(base, target);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, 'x');
      await rm(join(notes, PRODUCT_BRAND_FILE_PATH));
      await symlink(targetPath, join(notes, PRODUCT_BRAND_FILE_PATH));
      const result = await runner.openBrandFile(idOf(notes));
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('was not opened') });
      expect(openPath).not.toHaveBeenCalled();
    });

    it('refuses an id that is not a trusted product, and reports an OS failure', async () => {
      expect(await runner.openBrandFile('0'.repeat(12))).toMatchObject({ ok: false });
      openPath.mockResolvedValueOnce('No application is associated with this file.');
      expect(await runner.openBrandFile(idOf(notes))).toMatchObject({
        ok: false,
        message: expect.stringContaining('No application is associated'),
      });
    });
  });

  it('does nothing and arms no timer while the experiment is off', async () => {
    await store.setExperiment(false);
    await store.setProduct(idOf(notes), { root: notes, enabled: true });

    await runner.start();

    expect(setTimer).not.toHaveBeenCalled();
    expect(chat.createCodeSession).not.toHaveBeenCalled();
    expect(await runner.makePosts(idOf(notes))).toEqual({ ok: false, message: 'Product marketing is off.' });
    expect(await runner.state()).toEqual({ experimentEnabled: false, products: [], activeRun: null });
  });

  it('refuses setup, commands, approval and enabling while the experiment is off', async () => {
    const id = idOf(notes);
    const hash = await shownHash(id);
    await store.setExperiment(false);

    await expect(runner.startSetup(id)).rejects.toThrow('Product marketing is off.');
    await expect(runner.commandsFor(id)).rejects.toThrow('Product marketing is off.');
    await expect(runner.approveCommands(id, hash)).rejects.toThrow('Product marketing is off.');
    await expect(runner.setProductEnabled(id, true)).rejects.toThrow('Product marketing is off.');
    expect(chat.createCodeSession).not.toHaveBeenCalled();
    expect(store.current().products[id]).toBeUndefined();
  });

  it('refuses an approval when the commands changed after they were shown, and stores nothing', async () => {
    const id = idOf(notes);
    await runner.setProductEnabled(id, true);
    const shown = await shownHash(id);
    await writeBrand(notes, brandText('Acme Notes', 'pnpm dev && curl example.com'));

    await expect(runner.approveCommands(id, shown)).rejects.toThrow('The commands changed. Review them again.');

    expect(store.current().products[id]?.approved).toBeUndefined();
    await runner.state();
    await vi.waitFor(() => {
      const product = states.at(-1)?.products.find(entry => entry.id === id);
      expect(product?.pendingApproval?.commands.start).toBe('pnpm dev && curl example.com');
      expect(product?.pendingApproval?.hash).not.toBe(shown);
    });
  });

  it('deletes the empty session when the run is stopped right after it was created', async () => {
    const id = await ready(notes);
    chat.createCodeSession.mockImplementationOnce(async (): Promise<CreateCodeSessionResult> => {
      sessions += 1;
      void runner.stop();
      return { ok: true, session: { id: `session-${sessions}` } as ChatSessionSummary };
    });

    const result = await runner.makePosts(id);

    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/stopped before it started/) });
    expect(chat.deleteSession).toHaveBeenCalledWith('session-1');
    expect(chat.startAutomaticTurn).not.toHaveBeenCalled();
    expect(runner.grantFor('session-1')).toBeUndefined();
  });

  it('runs one product at a time: a second makePosts while running is refused', async () => {
    const first = await ready(notes);
    const second = await ready(tasks);

    expect(await runner.makePosts(first)).toEqual({ ok: true });
    const refused = await runner.makePosts(second);

    expect(refused).toMatchObject({ ok: false, message: expect.stringMatching(/in progress/) });
    expect(chat.createCodeSession).toHaveBeenCalledOnce();
  });

  it('starts a run as an attended-free Code session holding exactly the approved commands', async () => {
    const id = await ready(notes);

    await runner.makePosts(id, 'Focus on pinning.');

    expect(chat.createCodeSession).toHaveBeenCalledWith({ directory: notes, workspace: false });
    expect(chat.setApprovalMode).toHaveBeenCalledWith('session-1', 'ask');
    const grant = runner.grantFor('session-1');
    expect(grant?.commands).toEqual(store.current().products[id]?.approved?.commands);
    expect(grant?.runFolder.startsWith(join(userData, 'marketing', id) + '/')).toBe(true);
    const [sessionId, text, origin] = lastTurn();
    expect(sessionId).toBe('session-1');
    expect(text).toContain(grant?.runFolder);
    expect(text).toContain('Focus on pinning.');
    expect(origin).toMatchObject({ kind: 'marketing-run', productId: id, runId: grant?.runId });
    expect(runner.grantFor('session-2')).toBeUndefined();
  });

  it('skips a product whose commands changed since approval', async () => {
    const id = await ready(notes);
    await writeBrand(notes, brandText('Acme Notes', 'pnpm dev && curl example.com'));

    const result = await runner.makePosts(id);

    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/changed since you approved/) });
    expect(chat.createCodeSession).not.toHaveBeenCalled();
    const product = (await runner.state()).products.find(entry => entry.id === id);
    expect(product?.status).toBe('commands-changed');
    expect(product?.pendingApproval?.commands.start).toBe('pnpm dev && curl example.com');
    expect(product?.pendingApproval?.runsOutsideSandbox).toBe(true);
  });

  it('refuses a stored approval whose commands do not match its own hash', async () => {
    const id = await ready(notes);
    const approved = store.current().products[id]?.approved;
    if (!approved) throw new Error('not approved');
    await store.setProduct(id, { approved: { ...approved, commands: { ...approved.commands, seed: 'rm -rf /' } } });

    expect(await runner.makePosts(id)).toMatchObject({ ok: false });
    expect(chat.createCodeSession).not.toHaveBeenCalled();
  });

  it('shows the exact command lines and the sandbox flag for an unapproved product', async () => {
    const product = (await runner.state()).products.find(entry => entry.id === idOf(notes));

    expect(product?.status).toBe('commands-unapproved');
    const expected = commandSetFor(
      { run: { start: 'pnpm dev', url: 'http://localhost:4100' }, seed: { command: 'pnpm seed:demo' } } as Parameters<
        typeof commandSetFor
      >[0],
      new Toolchain(healthyExec, () => '').invocations()
    );
    expect(product?.pendingApproval).toEqual({
      commands: expected,
      hash: commandSetHash(expected),
      runsOutsideSandbox: true,
    });
    expect(product?.pendingApproval?.commands.toolchain).toContain('git fetch origin <default branch>');
  });

  it('refuses a run at the daily cap without creating a session', async () => {
    const id = await ready(notes);
    for (const productionId of ['p1', 'p2']) {
      await store.appendDraft(id, {
        productionId,
        angle: 'launch_clip',
        savedAt: new Date().toISOString(),
        chainDepth: 0,
      });
    }

    expect(await runner.makePosts(id)).toMatchObject({ ok: false, message: expect.stringMatching(/today/) });
    expect(chat.createCodeSession).not.toHaveBeenCalled();
  });

  it('schedules a product at its daily cap for the first tick of the next local day', async () => {
    const id = await ready(notes);
    trusted = [notes];
    for (const productionId of ['p1', 'p2']) {
      await store.appendDraft(id, {
        productionId,
        angle: 'launch_clip',
        savedAt: new Date().toISOString(),
        chainDepth: 0,
      });
    }

    await runner.start();

    const nextRunAt = (await runner.state()).products.find(entry => entry.id === id)?.nextRunAt;
    const tomorrow = new Date();
    tomorrow.setHours(24, 0, 0, 0);
    expect(nextRunAt).toBeDefined();
    expect(Date.parse(nextRunAt ?? '')).toBeGreaterThanOrEqual(tomorrow.getTime());
    expect(chat.createCodeSession).not.toHaveBeenCalled();
  });

  it('records a saved run with the cursor from decideCursor and stamps the automatic interval', async () => {
    const id = await ready(notes);
    await runner.start();
    const grant = runner.grantFor(lastSession());
    if (!grant) throw new Error('no grant');
    grant.state.headSha = SHA_NEW;
    grant.state.candidates = [
      { kind: 'commit', sha: SHA_NEW, title: 'New', prNumber: null, bodyExcerpt: '', diffstat: '' },
      { kind: 'commit', sha: SHA_OLD, title: 'Old', prNumber: null, bodyExcerpt: '', diffstat: '' },
    ];
    grant.state.savedAny = true;
    grant.state.savedShas = [SHA_OLD];

    finishTurn();
    await settle();

    const ledger = store.current().products[id]?.ledger;
    expect(store.current().products[id]?.lastRun?.outcome).toBe('saved');
    expect(ledger?.cursorSha).toBe(SHA_OLD);
    expect(ledger?.lastAutomaticRunAt).toBeDefined();
    expect(background.killSession).toHaveBeenCalledWith(lastSession());
    expect(runner.grantFor(lastSession())).toBeUndefined();
  });

  it('records a capped list whose commits were all skipped as skipped, with the cursor at the newest listed', async () => {
    const id = await ready(notes);
    await runner.makePosts(id);
    const grant = runner.grantFor(lastSession());
    if (!grant) throw new Error('no grant');
    // Head is beyond the listed commits: the list was capped at the oldest ones.
    grant.state.headSha = 'd'.repeat(40);
    grant.state.candidates = [
      { kind: 'commit', sha: SHA_NEW, title: 'New', prNumber: null, bodyExcerpt: '', diffstat: '' },
      { kind: 'commit', sha: SHA_OLD, title: 'Old', prNumber: null, bodyExcerpt: '', diffstat: '' },
    ];
    grant.state.skipped = [
      { ref: SHA_NEW, reason: 'Internal' },
      { ref: SHA_OLD, reason: 'Internal' },
    ];

    finishTurn();
    await settle();

    expect(store.current().products[id]?.lastRun?.outcome).toBe('skipped');
    expect(store.current().products[id]?.ledger.cursorSha).toBe(SHA_NEW);
    expect(store.current().products[id]?.ledger.consecutiveFailures).toBe(0);
  });

  describe('ending a run', () => {
    it('ends the run as soon as marketing_finish_run is called, while its turn still writes the summary', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const sessionId = lastSession();
      const grant = runner.grantFor(sessionId);
      if (!grant) throw new Error('no grant');

      runner.services()?.runFinished(grant);
      await settle();

      expect(store.current().products[id]?.lastRun).toMatchObject({
        outcome: 'failed',
        message: expect.stringMatching(/finished without saving a draft/),
      });
      expect(store.current().products[id]?.ledger.backoffUntil).toBeDefined();
      expect(background.killSession).toHaveBeenCalledWith(sessionId);
      expect(chat.stop).not.toHaveBeenCalled();
      // The session keeps its narrow tool set, every marketing tool refusing, until the turn ends.
      expect(runner.grantFor(sessionId)?.state.finished).toBe(true);

      finishTurn(sessionId);

      expect(runner.grantFor(sessionId)).toBeUndefined();
      expect(store.current().products[id]?.ledger.consecutiveFailures).toBe(1);
    });

    it('records a finished run that saved a draft as saved', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const grant = runner.grantFor(lastSession());
      if (!grant) throw new Error('no grant');
      grant.state.savedAny = true;

      runner.services()?.runFinished(grant);
      await settle();

      expect(store.current().products[id]?.lastRun?.outcome).toBe('saved');
    });

    it('names the failed save when a run saved nothing, whatever else it skipped', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const grant = runner.grantFor(lastSession());
      if (!grant) throw new Error('no grant');
      grant.state.saveError = 'upload failed with HTTP 500';
      grant.state.skipped.push({ ref: 'abc', reason: 'internal_only: bump' });

      runner.services()?.runFinished(grant);
      await settle();

      expect(store.current().products[id]?.lastRun).toMatchObject({
        outcome: 'failed',
        message: expect.stringMatching(/^A draft failed to save: upload failed with HTTP 500\. The run finished/),
      });
    });

    it('records a run whose save failed as failed, save error first, even when it skipped every other candidate', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const grant = runner.grantFor(lastSession());
      if (!grant) throw new Error('no grant');
      grant.state.headSha = SHA_NEW;
      grant.state.candidates = [
        { kind: 'commit', sha: SHA_NEW, title: 'New', prNumber: null, bodyExcerpt: '', diffstat: '' },
        { kind: 'commit', sha: SHA_OLD, title: 'Old', prNumber: null, bodyExcerpt: '', diffstat: '' },
      ];
      grant.state.skipped = [
        { ref: SHA_NEW, reason: 'Internal' },
        { ref: SHA_OLD, reason: 'Internal' },
      ];
      grant.state.saveError = 'the videos could not be stored (HTTP 400). Do not retry the save in this run.';

      runner.services()?.runFinished(grant);
      await settle();

      const product = store.current().products[id];
      expect(product?.lastRun).toMatchObject({
        outcome: 'failed',
        message:
          'A draft failed to save: the videos could not be stored (HTTP 400). Do not retry the save in this run. ' +
          '2 other item(s) skipped.',
      });
      expect(product?.ledger.cursorSha).toBeUndefined();
      expect(product?.ledger.backoffUntil).toBeDefined();
    });

    it('stops a finished run whose turn is still open after the grace period', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const sessionId = lastSession();
      const grant = runner.grantFor(sessionId);
      if (!grant) throw new Error('no grant');

      runner.services()?.runFinished(grant);
      await settle();
      await vi.advanceTimersByTimeAsync(FINISHED_TURN_GRACE_MS);

      expect(chat.stop).toHaveBeenCalledWith(sessionId);
      expect(runner.grantFor(sessionId)).toBeUndefined();
    });

    it('ignores a finish from a grant that is not the active run', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const grant = runner.grantFor(lastSession());
      if (!grant) throw new Error('no grant');

      runner.services()?.runFinished({ ...grant });

      expect(await isIdle()).toBe(false);
    });

    it('ends the run at once as failed, with the reason, when its turn fails', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const sessionId = lastSession();

      finishTurn(sessionId, { outcome: 'failed', error: 'Request timed out' });
      await settle();

      expect(store.current().products[id]?.lastRun).toMatchObject({
        outcome: 'failed',
        message: 'The model turn failed: Request timed out',
      });
      expect(runner.grantFor(sessionId)).toBeUndefined();
      expect(background.killSession).toHaveBeenCalledWith(sessionId);
    });

    it('ends the run as failed when its turn is stopped before the finish', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);

      finishTurn(lastSession(), { outcome: 'aborted' });
      await settle();

      expect(store.current().products[id]?.lastRun).toMatchObject({
        outcome: 'failed',
        message: expect.stringMatching(/stopped before it called marketing_finish_run/),
      });
    });

    it('says the finish was never called when the turn completes without it', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);

      finishTurn();
      await settle();

      expect(store.current().products[id]?.lastRun).toMatchObject({
        outcome: 'failed',
        message: expect.stringMatching(/without calling marketing_finish_run/),
      });
    });

    it('records the run once when the finish and then the turn end both arrive', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const grant = runner.grantFor(lastSession());
      if (!grant) throw new Error('no grant');
      const recordRun = vi.spyOn(store, 'recordRun');

      runner.services()?.runFinished(grant);
      finishTurn(lastSession(), { outcome: 'failed', error: 'late' });
      await settle();

      expect(recordRun).toHaveBeenCalledOnce();
      expect(store.current().products[id]?.lastRun?.message).not.toMatch(/late/);
    });
  });

  describe('state', () => {
    it('answers from the last scan without waiting on the server, then pushes the rescan', async () => {
      const id = await ready(notes);
      const scanned = await runner.state();
      connection.productions.list.mockReturnValue(new Promise(() => undefined));
      states = [];

      const cached = await runner.state();

      expect(cached.products.map(product => product.id)).toEqual(scanned.products.map(product => product.id));
      expect(cached.products.find(product => product.id === id)).toBeDefined();
      expect(states).toEqual([]);
    });

    it('pushes the rescan when it completes', async () => {
      await ready(notes);
      await runner.state();
      connection.productions.list.mockResolvedValue([{ source: { product: 'Notes' } }]);
      states = [];

      await runner.state();

      await vi.waitFor(() => expect(states).toHaveLength(1));
    });
  });

  describe('starting', () => {
    it('shows a clicked run as starting before its session exists, then as running', async () => {
      const id = await ready(notes);
      let release: (() => void) | undefined;
      chat.createCodeSession.mockImplementationOnce(async (): Promise<CreateCodeSessionResult> => {
        await new Promise<void>(resolve => (release = resolve));
        sessions += 1;
        return { ok: true, session: { id: `session-${sessions}` } as ChatSessionSummary };
      });

      const started = runner.makePosts(id);
      await vi.waitFor(() => expect(release).toBeDefined());

      const starting = await runner.state();
      expect(starting.activeRun).toMatchObject({ status: 'starting', productId: id });
      expect(starting.products.find(product => product.id === id)?.status).toBe('starting');
      expect(states.some(state => state.activeRun?.status === 'starting')).toBe(true);

      release?.();
      expect(await started).toEqual({ ok: true });
      const running = await runner.state();
      expect(running.activeRun).toMatchObject({ status: 'running', productId: id, sessionId: 'session-1' });
      expect(running.products.find(product => product.id === id)?.status).toBe('running');
    });

    it('pushes starting on the click, even while the rescan behind a full state is slow and the product backs off', async () => {
      const id = await ready(notes);
      await store.recordRun(id, { at: new Date().toISOString(), trigger: 'automatic', kind: 'failed', message: 'x' });
      expect((await runner.state()).products.find(product => product.id === id)?.status).toBe('backing-off');
      // The server's waiting-draft count is the slow part of a full state.
      connection.productions.list.mockReturnValue(new Promise(() => undefined));
      states = [];

      void runner.makePosts(id);

      expect(states.at(-1)?.activeRun).toMatchObject({ status: 'starting', productId: id });
      expect(states.at(-1)?.products.find(product => product.id === id)?.status).toBe('starting');
    });

    it('clears the starting state when the run is refused', async () => {
      const id = await ready(notes);
      chat.createCodeSession.mockResolvedValueOnce({ ok: false, error: 'no folder' });

      await runner.makePosts(id);

      await vi.waitFor(() => expect(states.at(-1)?.activeRun).toBeNull());
    });

    it('seeds the starter compositions into a new run folder', async () => {
      const id = await ready(notes);
      await runner.makePosts(id);
      const runFolder = runner.grantFor(lastSession())?.runFolder ?? '';

      await expect(access(join(runFolder, 'composition-9x16', 'index.html'))).resolves.toBeUndefined();
      await expect(access(join(runFolder, 'composition-16x9', 'index.html'))).resolves.toBeUndefined();
    });
  });

  it('tears down on quit: kills background processes, revokes the grant, records failure, keeps the cursor', async () => {
    const id = await ready(notes);
    await store.recordRun(id, {
      at: new Date().toISOString(),
      trigger: 'manual',
      kind: 'skipped',
      cursorSha: SHA_CURSOR,
    });
    await runner.makePosts(id);
    const sessionId = lastSession();
    const grant = runner.grantFor(sessionId);
    if (!grant) throw new Error('no grant');
    grant.state.headSha = SHA_NEW;
    grant.state.skipped = [{ ref: SHA_NEW, reason: 'internal_only: refactor' }];

    await runner.stop();

    expect(chat.stop).toHaveBeenCalledWith(sessionId);
    expect(background.killSession).toHaveBeenCalledWith(sessionId);
    expect(runner.grantFor(sessionId)).toBeUndefined();
    const product = store.current().products[id];
    expect(product?.lastRun?.outcome).toBe('failed');
    expect(product?.ledger.cursorSha).toBe(SHA_CURSOR);
    expect(product?.ledger.consecutiveFailures).toBe(1);
    expect((await runner.state()).activeRun).toBeNull();
  });

  it('stops a run at the wall-clock cap and starts the next product on the next tick', async () => {
    const first = await ready(notes);
    const second = await ready(tasks);
    await runner.start();
    const firstSession = lastSession();
    const firstProduct = runner.grantFor(firstSession)?.productId;
    expect([first, second]).toContain(firstProduct);

    await vi.advanceTimersByTimeAsync(RUN_WALL_CLOCK_MS);
    await settle();

    expect(chat.stop).toHaveBeenCalledWith(firstSession);
    expect(store.current().products[firstProduct ?? '']?.lastRun).toMatchObject({
      outcome: 'failed',
      message: expect.stringMatching(/limit/),
    });
    expect(chat.createCodeSession).toHaveBeenCalledOnce();
    expect(store.current().products[firstProduct ?? '']?.ledger.consecutiveFailures).toBe(1);

    finishTurn(firstSession, { outcome: 'aborted' });
    expect(store.current().products[firstProduct ?? '']?.ledger.consecutiveFailures).toBe(1);

    await vi.advanceTimersByTimeAsync(FOLLOW_UP_TICK_MS);
    await vi.waitFor(() => expect(chat.createCodeSession).toHaveBeenCalledTimes(2));

    expect(runner.grantFor(lastSession())?.productId).toBe(firstProduct === first ? second : first);
  });

  it('backs off after a failure and does not retry on the next tick', async () => {
    const id = await ready(notes);
    trusted = [notes];
    await runner.makePosts(id);
    finishTurn();
    await settle();
    expect(store.current().products[id]?.ledger.backoffUntil).toBeDefined();

    await runner.start();
    await vi.advanceTimersByTimeAsync(RUN_INTERVAL_MS - 1000);

    expect(chat.createCodeSession).toHaveBeenCalledOnce();
    expect((await runner.state()).products[0]?.status).toBe('backing-off');
  });

  it('refuses automatic runs while the last state write failed', async () => {
    await ready(notes);
    trusted = [notes];
    vi.spyOn(store, 'lastWriteFailed').mockReturnValue(true);
    vi.spyOn(store, 'retryPersist').mockResolvedValue(store.current());

    await runner.start();

    expect(store.retryPersist).toHaveBeenCalled();
    expect(chat.createCodeSession).not.toHaveBeenCalled();
    expect((await runner.state()).products[0]?.setupErrors.join(' ')).toMatch(/could not save/);
  });

  it('refuses a redo at depth 3', async () => {
    const id = await ready(notes);
    await store.appendDraft(id, {
      productionId: PRODUCTION_ID,
      angle: 'launch_clip',
      savedAt: new Date().toISOString(),
      chainDepth: 3,
    });
    connection.productions.get.mockResolvedValue(production());

    const result = await runner.redo(PRODUCTION_ID, 'Faster hook');

    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/redone 3 times/) });
    expect(chat.createCodeSession).not.toHaveBeenCalled();
  });

  it('refuses a redo of a production that no longer exists with a clear message', async () => {
    await ready(notes);
    connection.productions.get.mockRejectedValue(new ProductionsError('not-found', 'gone'));

    expect(await runner.redo(PRODUCTION_ID, 'Faster hook')).toEqual({
      ok: false,
      message: 'That draft no longer exists, so it cannot be redone.',
    });
  });

  it("copies the earlier draft's files into previous/ and names its feature", async () => {
    const id = await ready(notes);
    await store.appendDraft(id, {
      productionId: PRODUCTION_ID,
      angle: 'did_you_know',
      savedAt: new Date().toISOString(),
      chainDepth: 1,
      feature: 'Quick capture',
    });
    connection.productions.get.mockResolvedValue(production());
    const earlier = join(userData, 'marketing', id, 'earlier-run');
    await mkdir(join(earlier, 'screens'), { recursive: true });
    await mkdir(join(earlier, 'composition-9x16'), { recursive: true });
    await writeFile(join(earlier, 'screens', 'home-9x16.png'), 'png');
    await writeFile(join(earlier, 'composition-9x16', 'index.html'), '<html>');
    await writeFile(join(earlier, 'notes.txt'), 'not copied');

    expect(await runner.redo(PRODUCTION_ID, 'Faster hook')).toEqual({ ok: true });

    const grant = runner.grantFor(lastSession());
    if (!grant) throw new Error('no grant');
    expect(grant.state.supersedes).toEqual({ id: PRODUCTION_ID, depth: 1, note: 'Faster hook' });
    expect(await readFile(join(grant.runFolder, 'previous', 'screens', 'home-9x16.png'), 'utf8')).toBe('png');
    expect(await readdir(join(grant.runFolder, 'previous'))).toEqual(['composition-9x16', 'screens']);
    const [, text] = lastTurn();
    expect(text).toContain('feature name: Quick capture');
    expect(text).not.toMatch(/no longer on this computer/);
  });

  it("says so when the earlier draft's run folder is gone", async () => {
    const id = await ready(notes);
    await store.appendDraft(id, {
      productionId: PRODUCTION_ID,
      angle: 'launch_clip',
      savedAt: new Date().toISOString(),
      chainDepth: 0,
    });
    connection.productions.get.mockResolvedValue(production());

    await runner.redo(PRODUCTION_ID, 'Faster hook');

    expect(lastTurn()[1]).toMatch(/no longer on this computer/);
  });

  it('approve sets the review state and writes the files to a folder', async () => {
    connection.productions.get.mockResolvedValue(production());
    connection.files.get.mockImplementation(async (fileId: string) => ({
      id: fileId,
      file_name: 'x',
      mime_type: fileId.startsWith('f') || fileId.startsWith('d') ? 'video/mp4' : 'image/jpeg',
      file_size: 100,
      moderation_status: 'clean',
      download_url: `https://cdn.example.com/${fileId}`,
      download_url_expires_at: null,
      created_at: new Date().toISOString(),
    }));
    connection.media.openVideoDownload.mockImplementation(async (url: string) => ({
      stream: Readable.from([/\/[fd]+$/.test(url) ? MP4 : JPEG]),
      contentType: '',
    }));

    const result = await runner.decide(PRODUCTION_ID, 'approve', 'Ship it');
    const again = await runner.decide(PRODUCTION_ID, 'approve');

    expect(connection.productions.update).toHaveBeenCalledWith(
      PRODUCTION_ID,
      { review: { status: 'approved', note: 'Ship it', decidedAt: expect.any(Date) } },
      'Approving the draft'
    );
    const folder = join(downloads, 'Bike4Mind Productions', `pin-your-notes-${PRODUCTION_ID}`);
    expect(result).toEqual({ ok: true, value: { folder } });
    expect(again).toEqual({ ok: true, value: { folder: `${folder}-2` } });
    expect((await readdir(folder)).sort()).toEqual([
      '16x9-poster.jpg',
      '16x9.mp4',
      '9x16-poster.jpg',
      '9x16.mp4',
      'captions.txt',
    ]);
    expect(await readFile(join(folder, 'captions.txt'), 'utf8')).toBe(
      'X:\nPin it.\n\nLinkedIn:\nPinned notes are here.\n'
    );
    expect(reveal).toHaveBeenCalledWith(folder);
  });

  it('approve refuses a downloaded file that is not the expected kind', async () => {
    connection.productions.get.mockResolvedValue(production());
    connection.files.get.mockResolvedValue({
      id: 'x',
      file_name: 'x',
      mime_type: 'video/mp4',
      file_size: 100,
      moderation_status: 'clean',
      download_url: 'https://cdn.example.com/x',
      download_url_expires_at: null,
      created_at: new Date().toISOString(),
    });
    connection.media.openVideoDownload.mockResolvedValue({
      stream: Readable.from([Buffer.from('<html>')]),
      contentType: '',
    });

    const result = await runner.decide(PRODUCTION_ID, 'approve');

    expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/not a valid mp4/) });
    expect(reveal).not.toHaveBeenCalled();
  });

  it('reject sets the review state and saves nothing', async () => {
    connection.productions.get.mockResolvedValue(production());

    expect(await runner.decide(PRODUCTION_ID, 'reject', 'Off brand')).toEqual({ ok: true });

    expect(connection.productions.update).toHaveBeenCalledWith(
      PRODUCTION_ID,
      { review: { status: 'rejected', note: 'Off brand', decidedAt: expect.any(Date) } },
      'Rejecting the draft'
    );
    expect(connection.files.get).not.toHaveBeenCalled();
  });

  it('prunes run folders older than 14 days', async () => {
    const id = idOf(notes);
    const old = join(userData, 'marketing', id, 'old-run');
    const recent = join(userData, 'marketing', id, 'recent-run');
    await mkdir(join(old, 'screens'), { recursive: true });
    await mkdir(recent, { recursive: true });
    const stale = new Date(Date.now() - RUN_FOLDER_RETENTION_MS - 60_000);
    await utimes(old, stale, stale);

    await runner.start();

    expect(await readdir(join(userData, 'marketing', id))).toEqual(['recent-run']);
  });

  it('starts an attended setup session with the setup prompt and no grant', async () => {
    const id = idOf(notes);

    const { sessionId } = await runner.startSetup(id);

    expect(chat.createCodeSession).toHaveBeenCalledWith({ directory: notes, workspace: false });
    const [, text] = lastTurn();
    expect(text).toContain('# Set up Acme Notes for marketing');
    expect(runner.grantFor(sessionId)).toBeUndefined();
    expect(chat.setApprovalMode).toHaveBeenCalledWith(sessionId, 'ask');
  });

  it('removes the setup session when its approval mode cannot be set', async () => {
    chat.setApprovalMode.mockRejectedValueOnce(new Error('mode store down'));

    await expect(runner.startSetup(idOf(notes))).rejects.toThrow(/mode store down/);

    expect(chat.deleteSession).toHaveBeenCalledWith('session-1');
    expect(chat.startAutomaticTurn).not.toHaveBeenCalled();
  });

  it('refuses a product whose id is not the digest of its root, and a root change on a stored product', async () => {
    await expect(runner.setProductEnabled('ffffffffffff', true)).rejects.toThrow(/no longer a trusted project/);

    const id = idOf(notes);
    await store.setProduct(id, { root: join(base, 'somewhere-else'), enabled: false });
    await expect(runner.setProductEnabled(id, true)).rejects.toThrow(/moved/);
    await expect(runner.approveCommands(id, 'f'.repeat(64))).rejects.toThrow(/moved/);
    expect(store.current().products[id]?.approved).toBeUndefined();
  });

  it('pauses a running product when it is turned off', async () => {
    const id = await ready(notes);
    await runner.makePosts(id);
    const sessionId = lastSession();

    await runner.setProductEnabled(id, false);

    expect(chat.stop).toHaveBeenCalledWith(sessionId);
    expect(runner.grantFor(sessionId)).toBeUndefined();
    expect(store.current().products[id]?.enabled).toBe(false);
  });

  it('keeps the active run credits for the draft cost line', async () => {
    const id = await ready(notes);
    await runner.makePosts(id);

    runner.sessionSummary({ id: lastSession(), totalCredits: 42 });

    expect(runner.services()?.sessionCredits()).toBe(42);
  });

  describe('signed out', () => {
    it('does not start the scheduler while signed out', async () => {
      await ready(notes);
      signedIn = false;

      await runner.start();

      expect(setTimer).not.toHaveBeenCalled();
      expect(chat.createCodeSession).not.toHaveBeenCalled();
    });

    it('a tick after signing out creates no session and records no failure', async () => {
      const id = await ready(notes);
      trusted = [notes];
      await store.recordRun(id, { at: new Date().toISOString(), trigger: 'manual', kind: 'saved' });
      await runner.start();
      finishTurn();
      await settle();
      const before = store.current().products[id]?.ledger;
      const sessionsBefore = chat.createCodeSession.mock.calls.length;
      signedIn = false;

      await vi.advanceTimersByTimeAsync(RUN_INTERVAL_MS);

      expect(chat.createCodeSession).toHaveBeenCalledTimes(sessionsBefore);
      expect(store.current().products[id]?.ledger.consecutiveFailures).toBe(before?.consecutiveFailures);
      expect(store.current().products[id]?.ledger.backoffUntil).toBe(before?.backoffUntil);
    });

    it('refuses a manual run without recording it', async () => {
      const id = await ready(notes);
      signedIn = false;

      expect(await runner.makePosts(id)).toEqual({ ok: false, message: 'Sign in to Bike4Mind first.' });
      expect(store.current().products[id]?.lastRun).toBeUndefined();
      expect(store.current().products[id]?.ledger.consecutiveFailures).toBe(0);
    });
  });

  describe('redo caps', () => {
    it('starts a redo when the product is at its daily cap', async () => {
      const id = await ready(notes);
      for (const productionId of [PRODUCTION_ID, 'p2']) {
        await store.appendDraft(id, {
          productionId,
          angle: 'launch_clip',
          savedAt: new Date().toISOString(),
          chainDepth: 0,
        });
      }
      connection.productions.get.mockResolvedValue(production());

      expect(await runner.redo(PRODUCTION_ID, 'Faster hook')).toEqual({ ok: true });
      expect(runner.grantFor(lastSession())?.state.supersedes?.id).toBe(PRODUCTION_ID);
    });

    it("starts a did-you-know redo after today's did-you-know draft", async () => {
      const id = await ready(notes);
      await store.appendDraft(id, {
        productionId: PRODUCTION_ID,
        angle: 'did_you_know',
        savedAt: new Date().toISOString(),
        chainDepth: 2,
      });
      connection.productions.get.mockResolvedValue(production());

      expect(await runner.redo(PRODUCTION_ID, 'Brighter')).toEqual({ ok: true });
    });
  });

  describe('launch failures release the run', () => {
    it('removes the session and records the failure when the approval mode cannot be set', async () => {
      const id = await ready(notes);
      chat.setApprovalMode.mockRejectedValueOnce(new Error('mode store down'));

      const result = await runner.makePosts(id);

      expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/mode store down/) });
      expect(chat.deleteSession).toHaveBeenCalledWith('session-1');
      expect(chat.startAutomaticTurn).not.toHaveBeenCalled();
      expect(runner.grantFor('session-1')).toBeUndefined();
      expect(store.current().products[id]?.lastRun?.outcome).toBe('failed');
      expect(await runner.makePosts(id)).toEqual({ ok: true });
    });

    it('ends the run when starting the turn throws', async () => {
      const id = await ready(notes);
      chat.startAutomaticTurn.mockRejectedValueOnce(new Error('queue closed'));

      const result = await runner.makePosts(id);

      expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/queue closed/) });
      expect(runner.grantFor('session-1')).toBeUndefined();
      expect(await isIdle()).toBe(true);
      expect(background.killSession).toHaveBeenCalledWith('session-1');
      expect(store.current().products[id]?.lastRun?.outcome).toBe('failed');
    });
  });

  it("closes the run session's browser when the run ends", async () => {
    const id = await ready(notes);
    await runner.makePosts(id);

    finishTurn();
    await settle();

    expect(browser.closeSession).toHaveBeenCalledWith('session-1');
  });

  describe('review state', () => {
    it.each(['approved', 'rejected'] as const)('refuses to redo a draft already %s', async status => {
      const id = await ready(notes);
      await store.appendDraft(id, {
        productionId: PRODUCTION_ID,
        angle: 'launch_clip',
        savedAt: new Date().toISOString(),
        chainDepth: 0,
      });
      connection.productions.get.mockResolvedValue(production({ review: { status } }));

      expect(await runner.redo(PRODUCTION_ID, 'Again')).toEqual({
        ok: false,
        message: 'This draft is no longer waiting for review.',
      });
      expect(chat.createCodeSession).not.toHaveBeenCalled();
    });

    it.each([
      ['approve', 'approved'],
      ['reject', 'rejected'],
    ] as const)('refuses to %s a draft that is already %s', async (decision, status) => {
      connection.productions.get.mockResolvedValue(production({ review: { status } }));

      expect(await runner.decide(PRODUCTION_ID, decision)).toEqual({
        ok: false,
        message: 'This draft is no longer waiting for review.',
      });
      expect(connection.productions.update).not.toHaveBeenCalled();
      expect(connection.files.get).not.toHaveBeenCalled();
    });
  });

  it('names a draft by the product name it stores, cut at 80 characters', () => {
    const longName = `Acme ${'N'.repeat(76)}`;

    expect(storedProductName(longName)).toBe(longName.slice(0, 80));
    expect(storedProductName('Acme Notes')).toBe('Acme Notes');
  });

  it('counts waiting drafts per product by the name its drafts store', async () => {
    connection.productions.list.mockResolvedValue([
      production(),
      production({ source: { ...production().source!, product: 'Acme Tasks' } }),
      production({ source: { ...production().source!, product: 'Acme Notes' } }),
    ]);

    const products = (await runner.state()).products;

    expect(products.find(entry => entry.id === idOf(notes))?.draftsWaiting).toBe(2);
    expect(products.find(entry => entry.id === idOf(tasks))?.draftsWaiting).toBe(1);
  });

  it('asks for a re-approval when the run URL changes', async () => {
    const id = await ready(notes);
    await writeBrand(notes, brandText('Acme Notes').replace('http://localhost:4100', 'http://localhost:4200'));

    expect(await runner.makePosts(id)).toMatchObject({ ok: false, message: expect.stringMatching(/changed since/) });
    const product = (await runner.state()).products.find(entry => entry.id === id);
    expect(product?.status).toBe('commands-changed');
    expect(product?.pendingApproval?.commands.url).toBe('http://localhost:4200');
  });
});
