import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioCompositionCreateBody } from '@bike4mind/common';
import type { BackgroundProcessRegistry } from '../tools/BackgroundProcessRegistry';
import type { BrowserContext, BrowserPage, ToolContext } from '../tools/types';
import { bootProductApp, performFormLogin } from './boot';
import {
  MAX_BOOTS_PER_RUN,
  MAX_CAPTURES_PER_RUN,
  MAX_CHECKS_PER_RUN,
  MAX_RENDERS_PER_RUN,
  MAX_VOICE_CALLS_PER_RUN,
} from './caps';
import { listCandidates } from './candidates';
import { captureScreens } from './capture';
import { dismissOverlays } from './dismissOverlays';
import { performEmailCodeLogin } from './emailCodeLogin';
import { createMailpitClient, type MailboxClient } from './mailbox';
import type { MarketingGrant, MarketingServices } from './grant';
import { TEST_APP_URL, testBrand, testGrant } from './grantFixture.testHelper';
import { MarketingStore, marketingStatePath } from './MarketingStore';
import { prepareMusicBed } from './music';
import { checkComposition, renderCut, snapshotStills } from './render';
import { MARKETING_TOOLS } from './tools';
import type { Toolchain } from './toolchain';
import { synthesizeVoice } from './voice';

vi.mock('./boot', async importOriginal => ({
  ...(await importOriginal<typeof import('./boot')>()),
  bootProductApp: vi.fn(),
  performFormLogin: vi.fn(),
}));
vi.mock('./mailbox', async importOriginal => ({
  ...(await importOriginal<typeof import('./mailbox')>()),
  createMailpitClient: vi.fn(),
}));
vi.mock('./emailCodeLogin', async importOriginal => ({
  ...(await importOriginal<typeof import('./emailCodeLogin')>()),
  performEmailCodeLogin: vi.fn(),
}));
vi.mock('./candidates', async importOriginal => ({
  ...(await importOriginal<typeof import('./candidates')>()),
  listCandidates: vi.fn(),
}));
vi.mock('./capture', async importOriginal => ({
  ...(await importOriginal<typeof import('./capture')>()),
  captureScreens: vi.fn(),
}));
vi.mock('./dismissOverlays', () => ({ dismissOverlays: vi.fn() }));
vi.mock('./voice', async importOriginal => ({
  ...(await importOriginal<typeof import('./voice')>()),
  synthesizeVoice: vi.fn(),
}));
vi.mock('./music', async importOriginal => ({
  ...(await importOriginal<typeof import('./music')>()),
  prepareMusicBed: vi.fn(),
}));
vi.mock('./render', async importOriginal => ({
  ...(await importOriginal<typeof import('./render')>()),
  renderCut: vi.fn(),
  checkComposition: vi.fn(),
  snapshotStills: vi.fn(),
}));

const PRODUCT = 'a1b2c3d4e5f6';
const SHA_NEW = 'b'.repeat(40);
const SHA_OLD = 'a'.repeat(40);
const PASSWORD = 'pw-secret-value-123';

function tool(name: string) {
  const found = MARKETING_TOOLS.find(candidate => candidate.schema.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

describe('marketing tools', () => {
  let root: string;
  let runFolder: string;
  let grant: MarketingGrant;
  let store: MarketingStore;
  let services: MarketingServices;
  let page: BrowserPage;
  let pageUrl: string;
  let background: Pick<BackgroundProcessRegistry, 'start' | 'kill' | 'tail' | 'get'>;
  let processStatus: string;
  let create: ReturnType<typeof vi.fn>;

  function context(overrides: Partial<ToolContext> = {}): ToolContext {
    const browser = { page: async () => page } as unknown as BrowserContext;
    return {
      roots: [root, runFolder],
      workingDirectory: root,
      signal: new AbortController().signal,
      sessionId: 'session-1',
      browser,
      background: background as BackgroundProcessRegistry,
      marketing: { ...services, grant },
      ...overrides,
    };
  }

  const run = (name: string, input: Record<string, unknown>, overrides: Partial<ToolContext> = {}) =>
    tool(name).run(input, context(overrides));

  beforeEach(async () => {
    vi.mocked(bootProductApp).mockReset();
    vi.mocked(performFormLogin).mockReset();
    vi.mocked(listCandidates).mockReset();
    vi.mocked(captureScreens).mockReset();
    vi.mocked(synthesizeVoice).mockReset();
    vi.mocked(renderCut).mockReset();
    vi.mocked(checkComposition).mockReset();
    vi.mocked(snapshotStills).mockReset();
    vi.mocked(prepareMusicBed).mockReset();
    const base = await realpath(await mkdtemp(join(tmpdir(), 'b4m-mtools-')));
    root = join(base, 'product');
    runFolder = join(base, 'userData', 'marketing', PRODUCT, 'run-1');
    await mkdir(root, { recursive: true });
    await mkdir(runFolder, { recursive: true });
    store = new MarketingStore(marketingStatePath(join(base, 'userData')));
    await store.load();
    await store.setProduct(PRODUCT, { root, enabled: true });
    grant = testGrant(root, runFolder);
    create = vi.fn(async (_body: StudioCompositionCreateBody) => ({ id: 'prod-new' }));
    let uploads = 0;
    services = {
      files: { upload: vi.fn(async () => ({ id: `file-${++uploads}` })) },
      productions: { create, update: vi.fn(async () => ({})) } as unknown as MarketingServices['productions'],
      media: { synthesizeSpeech: vi.fn() } as unknown as MarketingServices['media'],
      store,
      toolchain: {
        preflight: vi.fn(async () => ({ ok: true as const, node: 'v22.1.0', ffmpeg: 'ffmpeg 7' })),
        env: () => ({ PATH: '/usr/bin' }),
      } as unknown as Toolchain,
      exec: vi.fn(async () => ({ stdout: '', stderr: '', code: 0 })),
      readEnv: vi.fn(async () => ({ APP_USER: 'demo@acme-notes.test', APP_PASSWORD: PASSWORD })),
      sessionCredits: () => 12,
      runFinished: vi.fn(),
      now: () => new Date('2026-12-04T10:00:00.000Z'),
    };
    pageUrl = `${TEST_APP_URL}/notes`;
    page = { currentUrl: () => pageUrl } as unknown as BrowserPage;
    processStatus = 'running';
    background = {
      start: vi.fn(),
      kill: vi.fn(async () => null),
      tail: vi.fn(() => ''),
      get: vi.fn(() => ({ status: processStatus }) as ReturnType<BackgroundProcessRegistry['get']>),
    };
  });

  it('refuses every marketing tool outside a marketing run', async () => {
    expect(MARKETING_TOOLS.map(candidate => candidate.schema.name)).toEqual([
      'marketing_candidates',
      'marketing_boot_app',
      'marketing_capture',
      'marketing_voice',
      'marketing_music',
      'marketing_check',
      'marketing_render',
      'marketing_snapshot',
      'marketing_save_draft',
      'marketing_finish_run',
    ]);
    for (const candidate of MARKETING_TOOLS) {
      // At the gate too, so a session that was never offered the tool gets no card for it.
      await expect(async () => candidate.approval?.({}, context({ marketing: undefined }))).rejects.toThrow(
        /marketing run/
      );
      await expect(candidate.run({}, context({ marketing: undefined }))).rejects.toThrow(/marketing run/);
      // A grant handed to the wrong conversation is no grant at all.
      await expect(candidate.run({}, context({ sessionId: 'session-2' }))).rejects.toThrow(/marketing run/);
    }
  });

  it('declares an approval on every marketing tool, so a deny rule and the grant both apply', () => {
    for (const candidate of MARKETING_TOOLS) {
      expect(candidate.approval).toBeDefined();
      expect(candidate.schema.parameters.additionalProperties).toBe(false);
    }
  });

  describe('marketing_candidates', () => {
    it('lists from the ledger cursor and keeps the candidates and head in the run scratch', async () => {
      await store.recordRun(PRODUCT, {
        at: '2026-12-03T10:00:00.000Z',
        trigger: 'manual',
        kind: 'saved',
        cursorSha: SHA_OLD,
      });
      await store.appendDraft(PRODUCT, {
        productionId: 'p1',
        angle: 'did_you_know',
        savedAt: '2026-12-03T10:00:00.000Z',
        chainDepth: 0,
        feature: 'Search',
      });
      const candidates = [
        {
          kind: 'commit' as const,
          sha: SHA_NEW,
          title: 'Add folders (#12)',
          prNumber: 12,
          bodyExcerpt: '',
          diffstat: '',
        },
      ];
      vi.mocked(listCandidates).mockResolvedValue({ headSha: SHA_NEW, candidates });

      const text = await run('marketing_candidates', {});

      expect(vi.mocked(listCandidates)).toHaveBeenCalledWith(
        root,
        expect.objectContaining({ cursorSha: SHA_OLD, recentFeatureNames: ['Search'], brand: grant.brand })
      );
      expect(grant.state.headSha).toBe(SHA_NEW);
      expect(grant.state.candidates).toEqual(candidates);
      expect(JSON.parse(text)).toMatchObject({ headSha: SHA_NEW, candidates });
    });
  });

  describe('marketing_boot_app', () => {
    it('runs the approved commands only, through the grant snapshot', async () => {
      vi.mocked(bootProductApp).mockResolvedValue({ processId: 'proc-1', url: TEST_APP_URL });
      grant.brand = testBrand({ run: { start: 'pnpm dev --edited-after-approval', url: TEST_APP_URL } });

      const text = await run('marketing_boot_app', {});

      const call = vi.mocked(bootProductApp).mock.calls[0]?.[0];
      expect(call?.commands).toBe(grant.commands);
      expect(call?.root).toBe(root);
      expect(call?.sessionId).toBe('session-1');
      expect(grant.state.bootedProcessId).toBe('proc-1');
      expect(text).toContain(TEST_APP_URL);

      // The runCommand it hands boot runs through a shell with the toolchain env, in the root.
      await call?.runCommand('pnpm seed:demo', root, new AbortController().signal);
      expect(services.exec).toHaveBeenCalledWith(
        '/bin/sh',
        ['-c', 'pnpm seed:demo'],
        expect.objectContaining({ cwd: root, env: { PATH: '/usr/bin' } })
      );
    });

    it('signs in with the credentials from the project env and never returns them', async () => {
      grant.brand = testBrand({
        run: { start: 'pnpm dev', url: TEST_APP_URL },
        login: { kind: 'form', path: '/login', userEnv: 'APP_USER', passwordEnv: 'APP_PASSWORD' },
      });
      vi.mocked(bootProductApp).mockResolvedValue({ processId: 'proc-1', url: TEST_APP_URL });

      const text = await run('marketing_boot_app', {});

      expect(services.readEnv).toHaveBeenCalledWith(root, ['APP_USER', 'APP_PASSWORD']);
      expect(vi.mocked(performFormLogin)).toHaveBeenCalledWith(page, {
        appUrl: TEST_APP_URL,
        path: '/login',
        user: 'demo@acme-notes.test',
        password: PASSWORD,
      });
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain('demo@acme-notes.test');
    });

    it('keeps the app running for the run and redacts the credentials when sign-in fails', async () => {
      grant.brand = testBrand({
        run: { start: 'pnpm dev', url: TEST_APP_URL },
        login: { kind: 'form', path: '/login', userEnv: 'APP_USER', passwordEnv: 'APP_PASSWORD' },
      });
      vi.mocked(bootProductApp).mockResolvedValue({ processId: 'proc-1', url: TEST_APP_URL });
      vi.mocked(performFormLogin).mockRejectedValue(new Error(`Login failed near ${PASSWORD} in ${root}/src`));

      const failure = run('marketing_boot_app', {});

      await expect(failure).rejects.toThrow(/Login failed/);
      const message = await failure.catch((error: Error) => error.message);
      expect(message).not.toContain(PASSWORD);
      expect(message).not.toContain(root);
      expect(message).toContain(`The app is still running at ${TEST_APP_URL}`);
      expect(background.kill).not.toHaveBeenCalled();
      expect(grant.state.bootedProcessId).toBe('proc-1');
    });

    it('refuses sign-in when a credential is missing, naming only the variable', async () => {
      grant.brand = testBrand({
        run: { start: 'pnpm dev', url: TEST_APP_URL },
        login: { kind: 'form', path: '/login', userEnv: 'APP_USER', passwordEnv: 'APP_PASSWORD' },
      });
      services.readEnv = vi.fn(async () => ({ APP_USER: 'demo@acme-notes.test' }));
      vi.mocked(bootProductApp).mockResolvedValue({ processId: 'proc-1', url: TEST_APP_URL });

      await expect(run('marketing_boot_app', {})).rejects.toThrow(/APP_PASSWORD/);
      expect(vi.mocked(performFormLogin)).not.toHaveBeenCalled();
      expect(background.kill).not.toHaveBeenCalled();
    });

    describe('email-code login', () => {
      const EMAIL = 'demo@acme-notes.test';
      const emailCodeLogin = {
        kind: 'email-code' as const,
        path: '/login',
        emailEnv: 'APP_EMAIL',
        codeLength: 6,
        codeWaitSec: 90,
        mailbox: { kind: 'mailpit' as const, url: 'http://localhost:8025/mailpit/' },
      };
      const mailboxClient: MailboxClient = { messagesTo: vi.fn(), readText: vi.fn() };

      beforeEach(() => {
        grant.brand = testBrand({ run: { start: 'pnpm dev', url: TEST_APP_URL }, login: emailCodeLogin });
        services.readEnv = vi.fn(async () => ({ APP_EMAIL: EMAIL }));
        vi.mocked(bootProductApp).mockResolvedValue({ processId: 'proc-1', url: TEST_APP_URL });
        vi.mocked(performEmailCodeLogin).mockReset();
        vi.mocked(createMailpitClient).mockReset().mockReturnValue(mailboxClient);
      });

      it('signs in with the email from the project env and never returns it', async () => {
        const signal = new AbortController().signal;
        const text = await run('marketing_boot_app', {}, { signal });

        expect(services.readEnv).toHaveBeenCalledWith(root, ['APP_EMAIL']);
        expect(vi.mocked(createMailpitClient)).toHaveBeenCalledWith('http://localhost:8025/mailpit/');
        expect(vi.mocked(performEmailCodeLogin)).toHaveBeenCalledWith(page, {
          appUrl: TEST_APP_URL,
          path: '/login',
          email: EMAIL,
          codeLength: 6,
          codeWaitMs: 90_000,
          mailbox: mailboxClient,
          mailboxUrl: 'http://localhost:8025/mailpit/',
          emailEnv: 'APP_EMAIL',
          signal,
        });
        expect(vi.mocked(performFormLogin)).not.toHaveBeenCalled();
        expect(text).toContain('signed in');
        expect(text).not.toContain(EMAIL);
      });

      it('keeps the app running and redacts the email when sign-in fails', async () => {
        vi.mocked(performEmailCodeLogin).mockRejectedValue(new Error(`Login failed for ${EMAIL}`));

        const message = await run('marketing_boot_app', {}).catch((error: Error) => error.message);

        expect(message).toMatch(/Login failed/);
        expect(message).not.toContain(EMAIL);
        expect(message).toContain('still running');
        expect(background.kill).not.toHaveBeenCalled();
      });

      it('refuses sign-in when the email variable is missing, naming only the variable', async () => {
        services.readEnv = vi.fn(async () => ({}));

        await expect(run('marketing_boot_app', {})).rejects.toThrow(
          'Sign-in is set up but APP_EMAIL is not set in .env or .env.local.'
        );
        expect(vi.mocked(performEmailCodeLogin)).not.toHaveBeenCalled();
        expect(background.kill).not.toHaveBeenCalled();
      });
    });

    it('does not boot a second app while one is running, and stops at MAX_BOOTS_PER_RUN attempts', async () => {
      vi.mocked(bootProductApp).mockRejectedValue(new Error('did not answer'));
      for (let attempt = 0; attempt < MAX_BOOTS_PER_RUN; attempt++) {
        await expect(run('marketing_boot_app', {})).rejects.toThrow(/did not answer/);
      }
      await expect(run('marketing_boot_app', {})).rejects.toThrow(/boots/);
      expect(vi.mocked(bootProductApp)).toHaveBeenCalledTimes(MAX_BOOTS_PER_RUN);

      grant.counters.boots = 0;
      grant.state.bootedProcessId = 'proc-9';
      await expect(run('marketing_boot_app', {})).rejects.toThrow(/already running/);
    });

    it('boots again once the earlier app process has exited', async () => {
      grant.state.bootedProcessId = 'proc-9';
      processStatus = 'exited';
      vi.mocked(bootProductApp).mockResolvedValue({ processId: 'proc-10', url: TEST_APP_URL });

      await run('marketing_boot_app', {});

      expect(background.get).toHaveBeenCalledWith('proc-9', 'session-1');
      expect(vi.mocked(bootProductApp)).toHaveBeenCalledTimes(1);
      expect(grant.state.bootedProcessId).toBe('proc-10');
    });
  });

  describe('marketing_capture', () => {
    beforeEach(() => {
      vi.mocked(dismissOverlays).mockReset();
      vi.mocked(dismissOverlays).mockResolvedValue({ remaining: [] });
      vi.mocked(captureScreens).mockImplementation(async (_page, input) => ({
        files: (input.sizes ?? ['9:16', '16:9']).map(aspect => ({
          aspect,
          path: join(input.runFolder, 'screens', `${input.name}-${aspect.replace(':', 'x')}.png`),
          width: 1,
          height: 1,
        })),
      }));
    });

    it('accepts the post sizes and refuses an unknown one', async () => {
      await run('marketing_capture', { name: 'home', sizes: ['1:1', '4:5'] });
      expect(vi.mocked(captureScreens).mock.calls[0]?.[1]).toEqual({ runFolder, name: 'home', sizes: ['1:1', '4:5'] });
      await expect(run('marketing_capture', { name: 'home', sizes: ['3:2'] })).rejects.toThrow();
    });

    it('returns run-folder-relative paths and dedupes the sizes', async () => {
      const text = await run('marketing_capture', { name: 'home', sizes: ['9:16', '9:16'] });
      expect(vi.mocked(captureScreens).mock.calls[0]?.[1]).toEqual({ runFolder, name: 'home', sizes: ['9:16'] });
      expect(text).toContain('screens/home-9x16.png');
      expect(text).not.toContain(runFolder);
    });

    it('dismisses overlays before capturing', async () => {
      const order: string[] = [];
      vi.mocked(dismissOverlays).mockImplementation(async () => {
        order.push('dismiss');
        return { remaining: [] };
      });
      vi.mocked(captureScreens).mockImplementation(async () => {
        order.push('capture');
        return { files: [] };
      });
      await run('marketing_capture', { name: 'home' });
      expect(order).toEqual(['dismiss', 'capture']);
    });

    it('reports an overlay that could not be dismissed in the result', async () => {
      vi.mocked(dismissOverlays).mockResolvedValue({ remaining: ['Welcome'] });
      const text = await run('marketing_capture', { name: 'home' });
      expect(text).toContain('screens/home-9x16.png');
      expect(text).toMatch(/overlay that could not be dismissed \(Welcome\)/);
    });

    it('refuses a page on another local port', async () => {
      pageUrl = 'http://localhost:4200/';
      await expect(run('marketing_capture', { name: 'home' })).rejects.toThrow(/own local app/);
      expect(vi.mocked(captureScreens)).not.toHaveBeenCalled();
    });

    it('marketing_capture stops at MAX_CAPTURES_PER_RUN', async () => {
      for (let index = 0; index < MAX_CAPTURES_PER_RUN; index++) {
        await run('marketing_capture', { name: `s-${index}`, sizes: ['9:16'] });
      }
      await expect(run('marketing_capture', { name: 'one-more', sizes: ['9:16'] })).rejects.toThrow(/captures/);
      expect(vi.mocked(captureScreens)).toHaveBeenCalledTimes(MAX_CAPTURES_PER_RUN);
    });

    it('counts a capture that failed, so a failing loop still reaches the cap', async () => {
      vi.mocked(captureScreens).mockRejectedValue(new Error('page crashed'));
      for (let index = 0; index < MAX_CAPTURES_PER_RUN / 2; index++) {
        await expect(run('marketing_capture', { name: 'home' })).rejects.toThrow(/page crashed/);
      }
      await expect(run('marketing_capture', { name: 'home' })).rejects.toThrow(/captures/);
      expect(vi.mocked(captureScreens)).toHaveBeenCalledTimes(MAX_CAPTURES_PER_RUN / 2);
    });
  });

  describe('marketing_voice', () => {
    it('marketing_voice stops at MAX_VOICE_CALLS_PER_RUN', async () => {
      vi.mocked(synthesizeVoice).mockImplementation(async (_client, input) => ({
        path: join(input.runFolder, 'voice', `${input.name}.mp3`),
        fabFileId: 'fab-1',
        words: [{ text: 'Hi', start_ms: 0, end_ms: 300 }],
        durationMs: 300,
        timing: 'provider',
      }));
      for (let index = 0; index < MAX_VOICE_CALLS_PER_RUN; index++) {
        const text = await run('marketing_voice', { name: `v-${index}`, text: 'Hi' });
        expect(text).toContain(`voice/v-${index}.mp3`);
        expect(text).not.toContain(runFolder);
      }
      await expect(run('marketing_voice', { name: 'extra', text: 'Hi' })).rejects.toThrow(/voice/);
      expect(vi.mocked(synthesizeVoice)).toHaveBeenCalledTimes(MAX_VOICE_CALLS_PER_RUN);
      expect(vi.mocked(synthesizeVoice).mock.calls[0]?.[1]).toMatchObject({ brand: grant.brand, runFolder });
    });

    it('says when the word timings are estimated and passes a clip measurer', async () => {
      vi.mocked(synthesizeVoice).mockImplementation(async (_client, input) => ({
        path: join(input.runFolder, 'voice', `${input.name}.mp3`),
        fabFileId: 'fab-1',
        words: [{ text: 'Hi', start_ms: 0, end_ms: 300 }],
        durationMs: 300,
        timing: 'estimated',
      }));

      const result: unknown = JSON.parse(await run('marketing_voice', { name: 'est', text: 'Hi' }));

      expect(result).toMatchObject({ timing: 'estimated', note: expect.stringMatching(/estimated/) });
      expect(vi.mocked(synthesizeVoice).mock.lastCall?.[1].measureDurationMs).toEqual(expect.any(Function));
      expect(vi.mocked(synthesizeVoice).mock.lastCall?.[1].measurePeakDb).toEqual(expect.any(Function));
    });
  });

  describe('marketing_music', () => {
    const withMusic = (music: Record<string, unknown>) => {
      grant = testGrant(root, runFolder, { brand: testBrand({ music }) });
    };

    it('refuses when the brand file sets no music, telling the model to use none', async () => {
      await expect(run('marketing_music', { cut_seconds: 18 })).rejects.toThrow(/no music bed.*no music/);
      expect(vi.mocked(prepareMusicBed)).not.toHaveBeenCalled();
    });

    it('prepares the bed once per run and returns an element timed to the cut', async () => {
      withMusic({ generate: true });
      vi.mocked(prepareMusicBed).mockResolvedValue({
        path: join(runFolder, 'music', 'bed.mp3'),
        source: 'generated',
        sourceDurationMs: 30_000,
        prompt: 'calm',
      });

      const first = JSON.parse(await run('marketing_music', { cut_seconds: 18.6 })) as Record<string, string>;
      expect(first.audio).toBe('music/bed.mp3');
      expect(first.element).toContain('data-duration="18.6"');
      expect(first.element).toContain('{"t":17.6,"v":0.12}');
      expect(first.note).toMatch(/generated for this product.*30\.0 s/);

      const second = JSON.parse(await run('marketing_music', { cut_seconds: 20 })) as Record<string, string>;
      expect(second.element).toContain('data-duration="20"');
      expect(vi.mocked(prepareMusicBed)).toHaveBeenCalledOnce();
      const [deps, input] = vi.mocked(prepareMusicBed).mock.calls[0]!;
      expect(input).toMatchObject({
        music: { generate: true },
        projectRoot: root,
        productFolder: join(runFolder, '..'),
        runFolder,
        idempotencyKey: 'marketing-music:run-1',
      });
      expect(deps.client).toBe(services.media);
    });

    it('caps generation at one per run through beforeGenerate', async () => {
      withMusic({ generate: true });
      vi.mocked(prepareMusicBed).mockImplementation(async deps => {
        deps.beforeGenerate?.();
        throw new Error('The music job ended as failed.');
      });
      await expect(run('marketing_music', { cut_seconds: 18 })).rejects.toThrow(/ended as failed/);
      await expect(run('marketing_music', { cut_seconds: 18 })).rejects.toThrow(/1 music generations/);
      expect(grant.counters.music).toBe(1);
    });

    it('refuses a cut length out of range', async () => {
      withMusic({ file: 'bed.mp3' });
      await expect(run('marketing_music', { cut_seconds: 40 })).rejects.toThrow(/cut_seconds/);
    });
  });

  describe('marketing_render', () => {
    beforeEach(async () => {
      await mkdir(join(runFolder, 'comp-9x16'), { recursive: true });
      vi.mocked(renderCut).mockImplementation(async (_toolchain, _exec, input) => {
        input.beforeRender?.();
        return {
          videoPath: join(input.runFolder, 'out', '9x16.mp4'),
          posterPath: join(input.runFolder, 'out', '9x16.jpg'),
          durationMs: 20_000,
          bytes: 1000,
        };
      });
    });

    it('renders a composition inside the run folder and returns relative paths', async () => {
      const text = await run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' });
      expect(vi.mocked(renderCut).mock.calls[0]?.[2]).toMatchObject({
        compositionDir: join(runFolder, 'comp-9x16'),
        runFolder,
        aspect: '9:16',
      });
      expect(JSON.parse(text)).toMatchObject({ video: 'out/9x16.mp4', poster: 'out/9x16.jpg', durationMs: 20_000 });
    });

    it('says the paths are relative to the run folder and names the exact files', async () => {
      const text = await run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' });

      const { paths } = JSON.parse(text) as { paths: string };
      expect(paths).toContain('Relative to the run folder, not to comp-9x16');
      expect(paths).toContain(join(runFolder, 'out', '9x16.mp4'));
      expect(paths).toContain(join(runFolder, 'out', '9x16.jpg'));
    });

    it('refuses an absolute or parent-relative composition path before rendering', async () => {
      await expect(run('marketing_render', { composition_dir: root, aspect: '9:16' })).rejects.toThrow(/relative/);
      await expect(run('marketing_render', { composition_dir: '../other', aspect: '9:16' })).rejects.toThrow(
        /relative/
      );
      expect(vi.mocked(renderCut)).not.toHaveBeenCalled();
    });

    it('reports a missing toolchain as the setup error, without rendering', async () => {
      services.toolchain.preflight = vi.fn(async () => ({
        ok: false as const,
        problems: ['ffmpeg is not on your PATH.'],
      }));
      await expect(run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' })).rejects.toThrow(/ffmpeg/);
      expect(vi.mocked(renderCut)).not.toHaveBeenCalled();
    });

    it('marketing_render stops at MAX_RENDERS_PER_RUN, refusing before it spends a check', async () => {
      for (let index = 0; index < MAX_RENDERS_PER_RUN; index++) {
        await run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' });
      }
      const checksBefore = grant.counters.checks;
      await expect(run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' })).rejects.toThrow(
        /renders/
      );
      expect(vi.mocked(renderCut)).toHaveBeenCalledTimes(MAX_RENDERS_PER_RUN);
      expect(grant.counters.checks).toBe(checksBefore);
    });

    it('spends a check, not a render, when the render fails its check', async () => {
      vi.mocked(renderCut).mockRejectedValue(new Error('hyperframes check found 1 error(s):\n- lint: bad'));

      const message = await run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' }).catch(
        (error: Error) => error.message
      );

      expect(grant.counters).toMatchObject({ renders: 0, checks: 1 });
      expect(message).toContain('lint: bad');
      expect(message).toContain(`Renders left: ${MAX_RENDERS_PER_RUN} of ${MAX_RENDERS_PER_RUN}.`);
      expect(message).toContain(`Checks left: ${MAX_CHECKS_PER_RUN - 1} of ${MAX_CHECKS_PER_RUN}.`);
    });

    it('counts a render that passed its check, and says what is left', async () => {
      const result = JSON.parse(await run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' }));

      expect(grant.counters).toMatchObject({ renders: 1, checks: 1 });
      expect(result.budget).toBe(
        `Renders left: ${MAX_RENDERS_PER_RUN - 1} of ${MAX_RENDERS_PER_RUN}. ` +
          `Checks left: ${MAX_CHECKS_PER_RUN - 1} of ${MAX_CHECKS_PER_RUN}.`
      );
    });
  });

  describe('marketing_snapshot', () => {
    beforeEach(async () => {
      await mkdir(join(runFolder, 'carousel-4x5'), { recursive: true });
      vi.mocked(snapshotStills).mockImplementation(async (_toolchain, _exec, input) => {
        input.beforeSnapshot?.();
        return {
          format: input.format,
          aspect: '4:5',
          stills: [1, 2].map((frame, order) => ({
            path: join(input.runFolder, 'out', `carousel-4x5-${frame}.png`),
            order,
            width: 1080,
            height: 1350,
            bytes: 500,
          })),
        };
      });
    });

    it('exports the stills of a composition in the run folder and returns save-ready relative paths', async () => {
      const result = JSON.parse(
        await run('marketing_snapshot', { composition_dir: 'carousel-4x5', format: 'carousel' })
      );

      expect(vi.mocked(snapshotStills).mock.calls[0]?.[2]).toMatchObject({
        compositionDir: join(runFolder, 'carousel-4x5'),
        runFolder,
        format: 'carousel',
      });
      expect(result.images).toEqual([
        { aspect: '4:5', path: 'out/carousel-4x5-1.png', width: 1080, height: 1350, bytes: 500 },
        { aspect: '4:5', path: 'out/carousel-4x5-2.png', width: 1080, height: 1350, bytes: 500 },
      ]);
      expect(grant.counters).toMatchObject({ renders: 1, checks: 1 });
      expect(vi.mocked(renderCut)).not.toHaveBeenCalled();
    });

    it('refuses an unknown format, a path outside the run folder, and a run out of renders', async () => {
      await expect(run('marketing_snapshot', { composition_dir: 'carousel-4x5', format: 'video' })).rejects.toThrow(
        /format/
      );
      await expect(run('marketing_snapshot', { composition_dir: '../x', format: 'image' })).rejects.toThrow(/relative/);
      grant.counters.renders = MAX_RENDERS_PER_RUN;
      await expect(run('marketing_snapshot', { composition_dir: 'carousel-4x5', format: 'carousel' })).rejects.toThrow(
        /renders/
      );
      expect(vi.mocked(snapshotStills)).not.toHaveBeenCalled();
      expect(grant.counters.checks).toBe(0);
    });

    it('spends a check, not a render, when the stills fail their check', async () => {
      vi.mocked(snapshotStills).mockRejectedValue(new Error('Refused: a carousel is 4:5 (1080x1350) only.'));

      const message = await run('marketing_snapshot', { composition_dir: 'carousel-4x5', format: 'carousel' }).catch(
        (error: Error) => error.message
      );

      expect(message).toContain('4:5 (1080x1350) only');
      expect(grant.counters).toMatchObject({ renders: 0, checks: 1 });
    });
  });

  describe('marketing_check', () => {
    beforeEach(async () => {
      await mkdir(join(runFolder, 'comp-9x16'), { recursive: true });
    });

    it('checks a composition inside the run folder without using a render', async () => {
      const text = await run('marketing_check', { composition_dir: 'comp-9x16' });

      expect(vi.mocked(checkComposition).mock.calls[0]?.[2]).toMatchObject({
        compositionDir: join(runFolder, 'comp-9x16'),
        runFolder,
      });
      expect(text).toMatch(/passed/);
      expect(text).toContain(`Renders left: ${MAX_RENDERS_PER_RUN} of`);
      expect(grant.counters).toMatchObject({ renders: 0, checks: 1 });
      expect(vi.mocked(renderCut)).not.toHaveBeenCalled();
    });

    it('reports the findings with the budget left when the check fails', async () => {
      vi.mocked(checkComposition).mockRejectedValue(new Error('hyperframes check found 1 error(s):\n- layout: hidden'));

      const message = await run('marketing_check', { composition_dir: 'comp-9x16' }).catch(
        (error: Error) => error.message
      );

      expect(message).toContain('layout: hidden');
      expect(message).toContain(`Checks left: ${MAX_CHECKS_PER_RUN - 1} of ${MAX_CHECKS_PER_RUN}.`);
    });

    it('stops at MAX_CHECKS_PER_RUN, counting the checks renders run', async () => {
      vi.mocked(renderCut).mockRejectedValue(new Error('hyperframes check found 1 error(s)'));
      await run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' }).catch(() => undefined);
      for (let index = 1; index < MAX_CHECKS_PER_RUN; index++) {
        await run('marketing_check', { composition_dir: 'comp-9x16' });
      }

      await expect(run('marketing_check', { composition_dir: 'comp-9x16' })).rejects.toThrow(/15 checks/);
      expect(vi.mocked(checkComposition)).toHaveBeenCalledTimes(MAX_CHECKS_PER_RUN - 1);
    });

    it('refuses a path outside the run folder before checking', async () => {
      await expect(run('marketing_check', { composition_dir: '../other' })).rejects.toThrow(/relative/);
      expect(vi.mocked(checkComposition)).not.toHaveBeenCalled();
      expect(grant.counters.checks).toBe(0);
    });

    it('keeps absolute paths outside the run folder out of the error text', async () => {
      vi.mocked(renderCut).mockRejectedValue(new Error(`hyperframes check failed: ${root}/node_modules/x missing`));
      const message = await run('marketing_render', { composition_dir: 'comp-9x16', aspect: '9:16' }).catch(
        (error: Error) => error.message
      );
      expect(message).toContain('hyperframes check failed');
      expect(message).not.toContain(root);
    });
  });

  describe('marketing_save_draft', () => {
    async function draftInput(): Promise<Record<string, unknown>> {
      for (const name of ['screens/a.png', 'out/9x16.mp4', 'out/9x16.jpg', 'out/16x9.mp4', 'out/16x9.jpg']) {
        await mkdir(join(runFolder, name, '..'), { recursive: true });
        await writeFile(join(runFolder, name), name);
      }
      return {
        title: 'Acme Notes ships folders',
        angle: 'launch_clip',
        item: { kind: 'commit', sha: SHA_NEW, prNumber: 12 },
        footage: 'real',
        scenes: [{ title: 'Hook', voiceLine: 'Folders are here.', screenshots: ['screens/a.png'] }],
        cuts: [
          { aspect: '9:16', video: 'out/9x16.mp4', poster: 'out/9x16.jpg', durationMs: 20_000 },
          { aspect: '16:9', video: 'out/16x9.mp4', poster: 'out/16x9.jpg', durationMs: 20_000 },
        ],
        socialCopy: { x: 'x', linkedin: 'l', instagram: 'i', tiktok: 't' },
        brief: 'Folders landed.',
      };
    }

    it('saves the draft and records its sha in the run scratch', async () => {
      const text = await run('marketing_save_draft', await draftInput());
      expect(text).toContain('prod-new');
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]?.[0].source).toMatchObject({
        product: 'Acme Notes',
        runId: 'run-1',
        costCredits: 12,
      });
      expect(grant.state.savedAny).toBe(true);
      expect(grant.state.savedShas).toEqual([SHA_NEW]);
    });

    it('keeps the failure for the runner and clears it when a later save works', async () => {
      create.mockRejectedValueOnce(new Error('server said no'));
      const input = await draftInput();

      await expect(run('marketing_save_draft', input)).rejects.toThrow(/server said no/);
      expect(grant.state.saveError).toContain('server said no');
      expect(grant.state.savedAny).toBe(false);

      await run('marketing_save_draft', input);
      expect(grant.state.saveError).toBeUndefined();
    });

    it('refuses an absolute path or a parent segment before uploading anything', async () => {
      const input = await draftInput();
      const absolute = { ...input, scenes: [{ title: 'Hook', screenshots: [join(root, 'secret.png')] }] };
      await expect(run('marketing_save_draft', absolute)).rejects.toThrow(/relative/);
      const parent = { ...input, scenes: [{ title: 'Hook', screenshots: ['../other-run/a.png'] }] };
      await expect(run('marketing_save_draft', parent)).rejects.toThrow(/relative/);
      expect(services.files.upload).not.toHaveBeenCalled();
      expect(grant.state.savedAny).toBe(false);
    });

    it('saves an image post from its stills, with no video cuts', async () => {
      for (const name of ['out/image-1x1.png', 'out/image-4x5.png']) {
        await mkdir(join(runFolder, 'out'), { recursive: true });
        await writeFile(join(runFolder, name), name);
      }
      const { cuts: _cuts, ...input } = await draftInput();

      await run('marketing_save_draft', {
        ...input,
        format: 'image',
        formatReason: 'One new setting, nothing to watch happen.',
        images: [
          { aspect: '1:1', path: 'out/image-1x1.png' },
          { aspect: '4:5', path: 'out/image-4x5.png' },
        ],
      });

      const body = create.mock.calls[0]?.[0] as StudioCompositionCreateBody;
      expect(body.source?.format).toBe('image');
      expect(body.deliverables?.map(deliverable => [deliverable.kind, deliverable.aspectRatio])).toEqual([
        ['image', '1:1'],
        ['image', '4:5'],
      ]);
    });

    it('refuses a still path outside the run folder before uploading', async () => {
      const { cuts: _cuts, ...input } = await draftInput();
      await expect(
        run('marketing_save_draft', { ...input, format: 'image', images: [{ aspect: '1:1', path: '../x.png' }] })
      ).rejects.toThrow(/relative/);
      expect(services.files.upload).not.toHaveBeenCalled();
    });

    it('marks a redo superseded once, then saves plain drafts', async () => {
      grant.state.supersedes = { id: 'prod-old', depth: 0, note: 'Shorter hook' };
      await run('marketing_save_draft', await draftInput());
      expect(create.mock.calls[0]?.[0].source).toMatchObject({ supersedes: 'prod-old' });
      expect(grant.state.supersedes).toBeUndefined();
    });
  });

  describe('marketing_finish_run', () => {
    beforeEach(() => {
      grant.state.headSha = SHA_NEW;
      grant.state.candidates = [
        { kind: 'commit', sha: SHA_NEW, title: 'b', prNumber: null, bodyExcerpt: '', diffstat: '' },
        { kind: 'commit', sha: SHA_OLD, title: 'a', prNumber: null, bodyExcerpt: '', diffstat: '' },
      ];
    });

    it('records the skips in scratch and suggests the cursor without writing the ledger', async () => {
      const recordRun = vi.spyOn(store, 'recordRun');
      grant.state.savedShas = [SHA_NEW];
      const text = await run('marketing_finish_run', {
        skipped: [{ ref: SHA_OLD, reason: 'internal_only', note: 'Dependency bump' }],
      });
      expect(grant.state.skipped).toEqual([{ ref: SHA_OLD, reason: 'internal_only: Dependency bump' }]);
      expect(text).toContain(SHA_NEW);
      expect(recordRun).not.toHaveBeenCalled();
      expect(store.current().products[PRODUCT]?.ledger.cursorSha).toBeUndefined();
    });

    it('keeps the cursor short of an item that was neither saved nor skipped', async () => {
      const text = await run('marketing_finish_run', { skipped: [] });
      expect(text).toMatch(/stays/);
    });

    it('tells the runner the run finished, and every marketing tool refuses afterwards', async () => {
      const text = await run('marketing_finish_run', { skipped: [] });

      expect(services.runFinished).toHaveBeenCalledExactlyOnceWith(grant);
      expect(grant.state.finished).toBe(true);
      expect(text).toMatch(/call no more tools/);
      await expect(run('marketing_finish_run', { skipped: [] })).rejects.toThrow(/has finished/);
      await expect(run('marketing_check', { composition_dir: 'x' })).rejects.toThrow(/has finished/);
      await expect(async () => tool('marketing_render').approval?.({}, context())).rejects.toThrow(/has finished/);
    });

    it('refuses a skip without a reason or note', async () => {
      await expect(run('marketing_finish_run', { skipped: [{ ref: SHA_OLD, note: 'meh' }] })).rejects.toThrow();
      await expect(
        run('marketing_finish_run', { skipped: [{ ref: SHA_OLD, reason: 'other', note: '   ' }] })
      ).rejects.toThrow();
      expect(grant.state.skipped).toEqual([]);
    });

    it('drops an entry held back by the daily cap, keeps the rest and says which was dropped', async () => {
      const text = await run('marketing_finish_run', {
        skipped: [
          { ref: SHA_OLD, reason: 'other', note: 'Daily cap reached' },
          { ref: 'Folders', reason: 'duplicate', note: 'Already posted' },
        ],
      });

      expect(grant.state.skipped).toEqual([{ ref: 'Folders', reason: 'duplicate: Already posted' }]);
      expect(text).toContain('1 item(s) skipped.');
      expect(text).toContain(`daily cap holds an item back for the next run rather than skipping it: ${SHA_OLD}.`);
      expect(grant.state.finished).toBe(true);
    });
  });
});
