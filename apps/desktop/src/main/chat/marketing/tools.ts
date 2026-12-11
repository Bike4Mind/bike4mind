import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import {
  PRODUCT_MARKETING_ANGLES,
  PRODUCT_MARKETING_DEFAULT_MAX_DRAFTS_PER_DAY,
  PRODUCT_MARKETING_FORMATS,
} from '@bike4mind/common';
import { isLocalUrl } from '@shared/browserUrl';
import { physicalTarget } from '../tools/paths';
import type { ApprovalPrompt, BrowserPage, ToolContext, ToolDefinition, ToolSchema } from '../tools/types';
import { bootProductApp, performFormLogin, type RunCommand } from './boot';
import {
  MAX_BOOTS_PER_RUN,
  MAX_CAPTURES_PER_RUN,
  MAX_CHECKS_PER_RUN,
  MAX_MUSIC_CALLS_PER_RUN,
  MAX_RENDERS_PER_RUN,
  MAX_VOICE_CALLS_PER_RUN,
  type ProductLedger,
} from './caps';
import { clampMaxCommits, listCandidates } from './candidates';
import { captureScreens, type CaptureAspect } from './capture';
import { dismissOverlays } from './dismissOverlays';
import { performEmailCodeLogin } from './emailCodeLogin';
import type { MarketingGrant, MarketingRunCounters, MarketingToolContext, MarketingToolName } from './grant';
import { createMailpitClient } from './mailbox';
import { MUSIC_BED_GAIN, musicBedElement, prepareMusicBed, RUN_MUSIC_BED_PATH } from './music';
import { checkComposition, renderCut, snapshotStills } from './render';
import { decideCursor, saveDraft, type DraftInput } from './saveDraft';
import { STILL_ASPECTS, STILL_FORMATS } from './stills';
import { ffmpegPeakDb, ffprobeDurationMs, synthesizeVoice } from './voice';

/** How long one approved install or seed command may run, in ms. */
const BOOT_COMMAND_TIMEOUT_MS = 10 * 60_000;
const COMMAND_OUTPUT_TAIL_CHARS = 2000;
const RECENT_FEATURES = 5;
const ASPECTS = ['9:16', '16:9'] as const;
const CAPTURE_ASPECTS = ['9:16', '16:9', '1:1', '4:5'] as const;
const DEFAULT_CAPTURE_ASPECTS: CaptureAspect[] = ['9:16', '16:9'];
const NAME_PATTERN = /^[a-z0-9-]{1,40}$/;
const SKIP_REASONS = ['not_marketable', 'duplicate', 'internal_only', 'other'] as const;
// F4: an item held back by the daily cap is not skipped; it stays for the next run.
const CAP_WORDING = /\b(daily|cap|caps|capped|quota|limit|limits)\b/i;
const isHeldBackByCap = (note: string) => CAP_WORDING.test(note);

class MarketingToolError extends Error {}

/** A run-folder-relative path: no absolute path, no home shorthand, no `..` segment. */
const runPathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    path =>
      !isAbsolute(path) &&
      !path.startsWith('~') &&
      !path.includes('\0') &&
      !path.split(/[\\/]/).some(segment => segment === '..'),
    'Must be a path relative to the run folder, without ".." segments'
  );

function parseInput<Schema extends z.ZodType>(schema: Schema, input: Record<string, unknown>): z.infer<Schema> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map(issue => `${issue.path.map(String).join('.') || 'input'}: ${issue.message}`);
  throw new MarketingToolError(`Invalid input: ${issues.join('; ')}`);
}

/**
 * The run's grant, only for the session it was issued to; every marketing tool refuses without one,
 * and after marketing_finish_run has ended the run.
 */
function requireRun(context: ToolContext): MarketingToolContext {
  const marketing = context.marketing;
  if (!marketing || !context.sessionId || marketing.grant.sessionId !== context.sessionId) {
    throw new MarketingToolError('This tool only runs inside a product marketing run.');
  }
  if (marketing.grant.state.finished) {
    throw new MarketingToolError('This marketing run has finished. Write your summary and stop.');
  }
  return marketing;
}

/** Bumped before the call it counts, so a call that keeps failing still reaches the cap. */
function claim(grant: MarketingGrant, counter: keyof MarketingRunCounters, amount: number, max: number, label: string) {
  if (grant.counters[counter] + amount > max) {
    throw new MarketingToolError(`Refused: this run has used its ${max} ${label}.`);
  }
  grant.counters[counter] += amount;
}

/** What is left of the run's render and check budgets, for every check and render result. */
function budgetLine(grant: MarketingGrant): string {
  const renders = MAX_RENDERS_PER_RUN - grant.counters.renders;
  const checks = MAX_CHECKS_PER_RUN - grant.counters.checks;
  return `Renders left: ${renders} of ${MAX_RENDERS_PER_RUN}. Checks left: ${checks} of ${MAX_CHECKS_PER_RUN}.`;
}

async function requireToolchain(toolchain: MarketingToolContext['toolchain'], signal: AbortSignal): Promise<void> {
  const report = await toolchain.preflight(signal);
  if (!report.ok) throw new MarketingToolError(`The video toolchain is not ready: ${report.problems.join(' ')}`);
}

function replaceAll(text: string, needle: string, replacement: string): string {
  return needle ? text.split(needle).join(replacement) : text;
}

/** A path as given and as resolved, longest first so the longer spelling is replaced before its prefix. */
async function spellings(path: string): Promise<string[]> {
  const real = await realpath(path).catch(() => path);
  return [...new Set([path, real])].sort((left, right) => right.length - left.length);
}

/**
 * Error text for the model: credentials redacted, the run folder shown as `<run>`, the product as
 * `<project>` and the home folder as `~`, so no absolute path outside the run folder leaves here.
 */
async function scrub(error: unknown, grant: MarketingGrant, secrets: readonly string[] = []): Promise<string> {
  let text = messageOf(error);
  for (const secret of secrets) text = replaceAll(text, secret, '[redacted]');
  for (const path of await spellings(grant.runFolder)) text = replaceAll(text, path, '<run>');
  for (const path of await spellings(grant.root)) text = replaceAll(text, path, '<project>');
  const home = homedir();
  if (home.length > 1) text = replaceAll(text, home, '~');
  return text;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toRunRelative(grant: MarketingGrant, path: string): string {
  return relative(grant.runFolder, path).split(sep).join('/');
}

/** `path` under the real run folder, every link followed; refused unless it stays strictly inside. */
async function resolveRunPath(grant: MarketingGrant, path: string): Promise<string> {
  const root = await realpath(grant.runFolder);
  const physical = await physicalTarget(join(root, path)).catch(() => null);
  if (physical === null || !physical.startsWith(root + sep)) {
    throw new MarketingToolError(`Refused: ${path} is not inside the run folder.`);
  }
  return physical;
}

function onAppOrigin(grant: MarketingGrant, url: string): boolean {
  if (!isLocalUrl(url)) return false;
  try {
    return new URL(url).origin === new URL(grant.brand.run.url).origin;
  } catch {
    return false;
  }
}

async function requirePage(context: ToolContext): Promise<BrowserPage> {
  if (!context.browser) throw new MarketingToolError('No browser is available to this run.');
  return context.browser.page();
}

function schema(
  name: MarketingToolName,
  description: string,
  properties: Record<string, unknown>,
  required: string[] = []
): ToolSchema {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    },
  };
}

/**
 * Wraps a marketing tool: refuses outside a run (at the gate, before any card, and again when run),
 * scrubs every error, and declares an approval so a deny rule still applies; the run's grant is
 * what lets it through without a card.
 */
function marketingTool(
  toolSchema: ToolSchema,
  detail: string,
  run: (input: Record<string, unknown>, marketing: MarketingToolContext, context: ToolContext) => Promise<string>
): ToolDefinition {
  return {
    schema: toolSchema,
    // Throwing here refuses the call without a card: outside a run there is nothing to approve.
    approval: (_input, context): ApprovalPrompt => {
      requireRun(context);
      return { detail, key: `marketing\x00${toolSchema.name}` };
    },
    async run(input, context) {
      const marketing = requireRun(context);
      try {
        return await run(input, marketing, context);
      } catch (error) {
        throw new Error(await scrub(error, marketing.grant));
      }
    },
  };
}

function recentFeatureNames(ledger: ProductLedger | undefined): string[] {
  return (ledger?.drafts ?? []).flatMap(draft => (draft.feature ? [draft.feature] : [])).slice(-RECENT_FEATURES);
}

const candidatesInput = z.object({ max_commits: z.number().int().positive().optional() }).strict();

export const marketingCandidates = marketingTool(
  schema(
    'marketing_candidates',
    'List what this run could make posts about: commits merged on the default branch since the last run ' +
      '(newest first) and brand features not used recently. Call it first.',
    { max_commits: { type: 'integer', description: 'At most this many commits (default 20, ceiling 50).' } }
  ),
  'List marketing candidates from the product repository',
  async (input, { grant, store, now }) => {
    const { max_commits: maxCommits } = parseInput(candidatesInput, input);
    const ledger = store.current().products[grant.productId]?.ledger;
    const list = await listCandidates(grant.root, {
      ...(ledger?.cursorSha === undefined ? {} : { cursorSha: ledger.cursorSha }),
      brand: grant.brand,
      recentFeatureNames: recentFeatureNames(ledger),
      now: now?.() ?? new Date(),
      maxCommits: clampMaxCommits(maxCommits),
    });
    grant.state.headSha = list.headSha;
    grant.state.candidates = list.candidates;
    return JSON.stringify(list, null, 2);
  }
);

/** Runs one approved command through a shell in the product root, with the toolchain's PATH. */
function approvedCommandRunner(marketing: MarketingToolContext): RunCommand {
  return async (command, cwd, signal) => {
    const result = await marketing.exec('/bin/sh', ['-c', command], {
      cwd,
      env: marketing.toolchain.env(),
      timeoutMs: BOOT_COMMAND_TIMEOUT_MS,
      signal,
    });
    if (result.code !== 0) {
      throw new Error(
        `${command} failed (exit ${result.code}): ${result.stderr.slice(-COMMAND_OUTPUT_TAIL_CHARS).trim()}`
      );
    }
  };
}

type BrandLogin = MarketingGrant['brand']['login'];

function missingEnvError(names: readonly string[], env: Record<string, string | undefined>): MarketingToolError | null {
  const missing = names.filter(name => !env[name]);
  if (missing.length === 0) return null;
  return new MarketingToolError(`Sign-in is set up but ${missing.join(' and ')} is not set in .env or .env.local.`);
}

/** The env var names a login reads; their values are the secrets kept out of results and errors. */
function loginEnvNames(login: Exclude<BrandLogin, { kind: 'none' }>): string[] {
  return login.kind === 'form' ? [login.userEnv, login.passwordEnv] : [login.emailEnv];
}

async function performLogin(
  page: BrowserPage,
  login: Exclude<BrandLogin, { kind: 'none' }>,
  env: Record<string, string | undefined>,
  appUrl: string,
  signal: AbortSignal
): Promise<void> {
  if (login.kind === 'form') {
    await performFormLogin(page, {
      appUrl,
      path: login.path,
      user: env[login.userEnv] ?? '',
      password: env[login.passwordEnv] ?? '',
    });
    return;
  }
  await performEmailCodeLogin(page, {
    appUrl,
    path: login.path,
    email: env[login.emailEnv] ?? '',
    codeLength: login.codeLength,
    codeWaitMs: login.codeWaitSec * 1000,
    mailbox: createMailpitClient(login.mailbox.url),
    mailboxUrl: login.mailbox.url,
    emailEnv: login.emailEnv,
    signal,
  });
}

/**
 * Signs in as the brand file's login says; the credential values never reach the result or an error.
 * A failed sign-in leaves the app running (the run's teardown stops it) so the run can still use it.
 */
async function signIn(marketing: MarketingToolContext, context: ToolContext): Promise<boolean> {
  const { grant } = marketing;
  const login = grant.brand.login;
  if (login.kind === 'none') return false;
  const names = loginEnvNames(login);
  const env = await marketing.readEnv(grant.root, names);
  const secrets = names.map(name => env[name]).filter((value): value is string => !!value);
  try {
    const missing = missingEnvError(names, env);
    if (missing) throw missing;
    await performLogin(await requirePage(context), login, env, grant.brand.run.url, context.signal);
    return true;
  } catch (error) {
    const reason = await scrub(error, grant, secrets);
    throw new MarketingToolError(
      `${reason}\nThe app is still running at ${grant.brand.run.url}, signed out. Open its pages with ` +
        'browser_navigate: sign in there if a page needs it, or capture pages that need no sign-in.'
    );
  }
}

export const marketingBootApp = marketingTool(
  schema(
    'marketing_boot_app',
    "Start the product's dev server with the user's approved install, start and seed commands, wait until it " +
      'answers, and sign in if the brand file sets a login. The only way this run may run those commands.',
    {}
  ),
  "Start the product's app with its approved commands",
  async (input, marketing, context) => {
    parseInput(z.object({}).strict(), input);
    const { grant } = marketing;
    // A dev server that has since exited is no longer running; the run may boot it again.
    const booted = grant.state.bootedProcessId;
    if (booted && context.background?.get(booted, grant.sessionId)?.status !== 'running') {
      delete grant.state.bootedProcessId;
    }
    if (grant.state.bootedProcessId) {
      throw new MarketingToolError(`The app is already running at ${grant.brand.run.url}.`);
    }
    if (!context.background) throw new MarketingToolError('Background processes are not available to this run.');
    claim(grant, 'boots', 1, MAX_BOOTS_PER_RUN, 'app boots');
    const started = await bootProductApp({
      root: grant.root,
      brand: grant.brand,
      commands: grant.commands,
      sessionId: grant.sessionId,
      background: context.background,
      runCommand: approvedCommandRunner(marketing),
      signal: context.signal,
    });
    grant.state.bootedProcessId = started.processId;
    const signedIn = await signIn(marketing, context);
    return `The app is running at ${started.url}${signedIn ? ' and signed in' : ''}. Open its pages with browser_navigate, then capture them with marketing_capture.`;
  }
);

const captureInput = z
  .object({ name: z.string().regex(NAME_PATTERN), sizes: z.array(z.enum(CAPTURE_ASPECTS)).min(1).max(4).optional() })
  .strict();

export const marketingCapture = marketingTool(
  schema(
    'marketing_capture',
    "Screenshot the current page of the product's local app at the deliverable sizes into the run folder.",
    {
      name: { type: 'string', description: 'File stem: 1-40 lowercase letters, digits or dashes.' },
      sizes: { type: 'array', items: { type: 'string', enum: CAPTURE_ASPECTS }, description: 'Default 9:16 and 16:9.' },
    },
    ['name']
  ),
  "Capture the product's local app",
  async (input, { grant }, context) => {
    const parsed = parseInput(captureInput, input);
    const sizes: CaptureAspect[] = [...new Set(parsed.sizes ?? DEFAULT_CAPTURE_ASPECTS)];
    const page = await requirePage(context);
    if (!onAppOrigin(grant, page.currentUrl())) {
      throw new MarketingToolError("Refused: captures are taken of the product's own local app only.");
    }
    claim(grant, 'captures', sizes.length, MAX_CAPTURES_PER_RUN, 'captures');
    const { remaining } = await dismissOverlays(page);
    const { files } = await captureScreens(page, { runFolder: grant.runFolder, name: parsed.name, sizes });
    const captured = JSON.stringify(files.map(file => ({ ...file, path: toRunRelative(grant, file.path) })));
    if (remaining.length === 0) return captured;
    return `${captured}\nWarning: the capture still shows an overlay that could not be dismissed (${remaining.join('; ')}). Close it through the app, then capture again.`;
  }
);

const voiceInput = z.object({ name: z.string().regex(NAME_PATTERN), text: z.string().min(1) }).strict();

export const marketingVoice = marketingTool(
  schema(
    'marketing_voice',
    'Narrate text in the brand voice. Saves voice/<name>.mp3 and voice/<name>.words.json (word timings for captions).',
    {
      name: { type: 'string', description: 'File stem: 1-40 lowercase letters, digits or dashes.' },
      text: { type: 'string', description: 'The narration, at most 1500 characters.' },
    },
    ['name', 'text']
  ),
  'Narrate in the brand voice (billed to your account)',
  async (input, { grant, media, toolchain, exec }, context) => {
    const parsed = parseInput(voiceInput, input);
    claim(grant, 'voice', 1, MAX_VOICE_CALLS_PER_RUN, 'voice calls');
    const voice = await synthesizeVoice(media, {
      text: parsed.text,
      brand: grant.brand,
      runFolder: grant.runFolder,
      name: parsed.name,
      signal: context.signal,
      measureDurationMs: ffprobeDurationMs(toolchain, exec),
      measurePeakDb: ffmpegPeakDb(toolchain, exec),
    });
    return JSON.stringify({
      audio: toRunRelative(grant, voice.path),
      words: `voice/${parsed.name}.words.json`,
      fabFileId: voice.fabFileId,
      durationMs: voice.durationMs,
      timing: voice.timing,
      ...(voice.timing === 'estimated' && {
        note: 'The server returned no word timings, so these are estimated from the clip length. Caption by phrase, not word by word.',
      }),
    });
  }
);

/** Wider than the 15 to 25.5 s render.ts accepts, so a cut still being sized is timed rather than refused. */
const musicInput = z.object({ cut_seconds: z.number().min(5).max(26) }).strict();

export const marketingMusic = marketingTool(
  schema(
    'marketing_music',
    'Put the brand\'s music bed in the run folder (music/bed.mp3) and return the <audio id="music"> element ' +
      'for a cut of cut_seconds: trimmed to the cut, low under the narration, with a fade at each end. ' +
      'Call it again with the new length whenever the cut length changes. Refused when the brand sets no music.',
    { cut_seconds: { type: 'number', description: "The cut's length in seconds: the root data-duration." } },
    ['cut_seconds']
  ),
  "Add the brand's music bed (a generated bed is billed to your account once, then reused)",
  async (input, { grant, media, toolchain, exec }, context) => {
    const parsed = parseInput(musicInput, input);
    const music = grant.brand.music;
    if (music === undefined) {
      throw new MarketingToolError('This brand file sets no music bed, so make the video with no music.');
    }
    let note = 'The bed is already in the run folder; the element is re-timed for this cut.';
    if (!grant.state.musicReady) {
      await requireToolchain(toolchain, context.signal);
      const bed = await prepareMusicBed(
        {
          client: media,
          exec,
          toolchain,
          measureDurationMs: ffprobeDurationMs(toolchain, exec),
          beforeGenerate: () => claim(grant, 'music', 1, MAX_MUSIC_CALLS_PER_RUN, 'music generations'),
        },
        {
          music,
          brand: grant.brand,
          projectRoot: grant.root,
          productFolder: dirname(grant.runFolder),
          runFolder: grant.runFolder,
          signal: context.signal,
          idempotencyKey: `marketing-music:${grant.runId}`,
        }
      );
      grant.state.musicReady = true;
      note = {
        file: "The bed is the brand file's own track",
        generated: 'The bed was generated for this product and is kept for later runs',
        reused: 'The bed is the one generated for this product on an earlier run',
      }[bed.source];
      note += `, ${(bed.sourceDurationMs / 1000).toFixed(1)} s long, looped or trimmed to fit any cut.`;
    }
    return JSON.stringify({
      audio: RUN_MUSIC_BED_PATH,
      element: musicBedElement(parsed.cut_seconds),
      note:
        `${note} Paste the element inside the root element after <audio id="voice">, as it is: it sits at ` +
        `${MUSIC_BED_GAIN} volume under the narration and fades in and out. Keep its data-duration equal to the ` +
        "root's data-duration; if the cut length changes, call marketing_music again for a new element.",
    });
  }
);

const checkInput = z.object({ composition_dir: runPathSchema }).strict();

export const marketingCheck = marketingTool(
  schema(
    'marketing_check',
    "Run `hyperframes check` on one composition in the run folder, after copying the run's screens/, voice/ and " +
      'music/ into it, and refuse a video unless the narration starts within 1 s and ends at most 1.5 s before ' +
      'the video (a still composition, marked data-post="still", needs no narration). Renders nothing and uses ' +
      'no render; call it after every edit until it passes, then marketing_render or marketing_snapshot.',
    { composition_dir: { type: 'string', description: 'The composition folder, relative to the run folder.' } },
    ['composition_dir']
  ),
  'Check a marketing composition',
  async (input, { grant, toolchain, exec }, context) => {
    const parsed = parseInput(checkInput, input);
    const compositionDir = await resolveRunPath(grant, parsed.composition_dir);
    await requireToolchain(toolchain, context.signal);
    claim(grant, 'checks', 1, MAX_CHECKS_PER_RUN, 'checks');
    try {
      await checkComposition(toolchain, exec, { compositionDir, runFolder: grant.runFolder, signal: context.signal });
    } catch (error) {
      throw new MarketingToolError(`${messageOf(error)}\n${budgetLine(grant)}`);
    }
    return `hyperframes check passed for ${parsed.composition_dir}. ${budgetLine(grant)}`;
  }
);

const renderInput = z.object({ composition_dir: runPathSchema, aspect: z.enum(ASPECTS) }).strict();

export const marketingRender = marketingTool(
  schema(
    'marketing_render',
    'Check, then render one Hyperframes composition to out/<aspect>.mp4 with a poster frame, both in the run ' +
      "folder's own out/ folder (not inside the composition folder). " +
      'Its check counts as a check; only a render that passed the check and started uses one of the renders.',
    {
      composition_dir: { type: 'string', description: 'The composition folder, relative to the run folder.' },
      aspect: { type: 'string', enum: ASPECTS },
    },
    ['composition_dir', 'aspect']
  ),
  'Render a marketing cut',
  async (input, { grant, toolchain, exec }, context) => {
    const parsed = parseInput(renderInput, input);
    const compositionDir = await resolveRunPath(grant, parsed.composition_dir);
    // Refused before the check, so a run out of renders does not spend a check finding that out.
    if (grant.counters.renders >= MAX_RENDERS_PER_RUN) {
      throw new MarketingToolError(`Refused: this run has used its ${MAX_RENDERS_PER_RUN} renders.`);
    }
    await requireToolchain(toolchain, context.signal);
    claim(grant, 'checks', 1, MAX_CHECKS_PER_RUN, 'checks');
    let cut: Awaited<ReturnType<typeof renderCut>>;
    try {
      cut = await renderCut(toolchain, exec, {
        compositionDir,
        runFolder: grant.runFolder,
        aspect: parsed.aspect,
        signal: context.signal,
        beforeRender: () => claim(grant, 'renders', 1, MAX_RENDERS_PER_RUN, 'renders'),
      });
    } catch (error) {
      throw new MarketingToolError(`${messageOf(error)}\n${budgetLine(grant)}`);
    }
    const video = toRunRelative(grant, cut.videoPath);
    const poster = toRunRelative(grant, cut.posterPath);
    return JSON.stringify({
      video,
      poster,
      paths:
        `Relative to the run folder, not to ${parsed.composition_dir}: the files are ${cut.videoPath} and ` +
        `${cut.posterPath}. Pass "${video}" and "${poster}" to marketing_save_draft as they are.`,
      durationMs: cut.durationMs,
      bytes: cut.bytes,
      budget: budgetLine(grant),
    });
  }
);

const snapshotInput = z.object({ composition_dir: runPathSchema, format: z.enum(STILL_FORMATS) }).strict();

export const marketingSnapshot = marketingTool(
  schema(
    'marketing_snapshot',
    'Check, then export a still composition (root data-post="still") as PNGs in the run folder\'s own out/ ' +
      'folder: an image post is one frame at 1:1 or 4:5 (out/image-1x1.png, out/image-4x5.png), a carousel is ' +
      '2 to 4 frames at 4:5 (out/carousel-4x5-1.png, ...). No video is rendered and no voice or music is ' +
      'needed. Its check counts as a check, and a snapshot that passed the check uses one of the renders.',
    {
      composition_dir: { type: 'string', description: 'The composition folder, relative to the run folder.' },
      format: { type: 'string', enum: STILL_FORMATS },
    },
    ['composition_dir', 'format']
  ),
  'Export marketing stills',
  async (input, { grant, toolchain, exec }, context) => {
    const parsed = parseInput(snapshotInput, input);
    const compositionDir = await resolveRunPath(grant, parsed.composition_dir);
    if (grant.counters.renders >= MAX_RENDERS_PER_RUN) {
      throw new MarketingToolError(`Refused: this run has used its ${MAX_RENDERS_PER_RUN} renders.`);
    }
    await requireToolchain(toolchain, context.signal);
    claim(grant, 'checks', 1, MAX_CHECKS_PER_RUN, 'checks');
    let result: Awaited<ReturnType<typeof snapshotStills>>;
    try {
      result = await snapshotStills(toolchain, exec, {
        compositionDir,
        runFolder: grant.runFolder,
        format: parsed.format,
        signal: context.signal,
        beforeSnapshot: () => claim(grant, 'renders', 1, MAX_RENDERS_PER_RUN, 'renders'),
      });
    } catch (error) {
      throw new MarketingToolError(`${messageOf(error)}\n${budgetLine(grant)}`);
    }
    const images = result.stills.map(still => ({
      aspect: result.aspect,
      path: toRunRelative(grant, still.path),
      width: still.width,
      height: still.height,
      bytes: still.bytes,
    }));
    return JSON.stringify({
      format: result.format,
      images,
      paths:
        `Relative to the run folder, not to ${parsed.composition_dir}. Pass these as marketing_save_draft ` +
        "images ({ aspect, path }), in this order, with the draft's format.",
      budget: budgetLine(grant),
    });
  }
);

const saveDraftInput = z
  .object({
    title: z.string(),
    angle: z.enum(PRODUCT_MARKETING_ANGLES),
    item: z.discriminatedUnion('kind', [
      z
        .object({ kind: z.literal('commit'), sha: z.string(), prNumber: z.number().int().positive().nullable() })
        .strict(),
      z.object({ kind: z.literal('feature'), name: z.string() }).strict(),
    ]),
    footage: z.enum(['real', 'rebuilt']),
    scenes: z.array(
      z.object({ title: z.string(), voiceLine: z.string().optional(), screenshots: z.array(runPathSchema) }).strict()
    ),
    format: z.enum(PRODUCT_MARKETING_FORMATS).optional(),
    formatReason: z.string().optional(),
    cuts: z
      .array(
        z
          .object({ aspect: z.enum(ASPECTS), video: runPathSchema, poster: runPathSchema, durationMs: z.number() })
          .strict()
      )
      .optional(),
    images: z.array(z.object({ aspect: z.enum(STILL_ASPECTS), path: runPathSchema }).strict()).optional(),
    socialCopy: z.object({ x: z.string(), linkedin: z.string(), instagram: z.string(), tiktok: z.string() }).strict(),
    brief: z.string(),
  })
  .strict();

export const marketingSaveDraft = marketingTool(
  schema(
    'marketing_save_draft',
    'Upload the screenshots and the deliverables (both video cuts, or the image post or carousel frames) and ' +
      'save the draft as a Production waiting for review. Nothing is posted anywhere.',
    {
      title: { type: 'string' },
      angle: { type: 'string', enum: PRODUCT_MARKETING_ANGLES },
      item: {
        type: 'object',
        description: '{ kind: "commit", sha (40 hex), prNumber (or null) } or { kind: "feature", name }.',
      },
      footage: {
        type: 'string',
        enum: ['real', 'rebuilt'],
        description: 'rebuilt when the app could not be captured.',
      },
      scenes: {
        type: 'array',
        description: '{ title, voiceLine?, screenshots: run-folder-relative png paths }',
        items: { type: 'object' },
      },
      format: {
        type: 'string',
        enum: PRODUCT_MARKETING_FORMATS,
        description: 'The format chosen in the plan. Default video.',
      },
      formatReason: { type: 'string', description: 'The one-line reason for the format, from the plan.' },
      cuts: {
        type: 'array',
        description:
          'Video only. One 9:16 and one 16:9: { aspect, video, poster, durationMs }, paths relative to the run folder.',
        items: { type: 'object' },
      },
      images: {
        type: 'array',
        description:
          'Image and carousel only, as marketing_snapshot returned them: { aspect, path }. An image is one 1:1 ' +
          'and one 4:5; a carousel is 2 to 4 frames at 4:5, in order.',
        items: { type: 'object' },
      },
      socialCopy: { type: 'object', description: '{ x, linkedin, instagram, tiktok }' },
      brief: { type: 'string' },
    },
    ['title', 'angle', 'item', 'footage', 'scenes', 'socialCopy', 'brief']
  ),
  'Save a marketing draft for your review',
  async (input, marketing) => {
    const { grant } = marketing;
    const parsed = parseInput(saveDraftInput, input);
    const draft: DraftInput = {
      ...parsed,
      scenes: await Promise.all(
        parsed.scenes.map(async scene => ({
          ...scene,
          screenshots: await Promise.all(scene.screenshots.map(path => resolveRunPath(grant, path))),
        }))
      ),
      cuts: await Promise.all(
        (parsed.cuts ?? []).map(async cut => ({
          aspect: cut.aspect,
          videoPath: await resolveRunPath(grant, cut.video),
          posterPath: await resolveRunPath(grant, cut.poster),
          durationMs: cut.durationMs,
        }))
      ),
      images: await Promise.all(
        (parsed.images ?? []).map(async image => ({
          aspect: image.aspect,
          path: await resolveRunPath(grant, image.path),
        }))
      ),
    };
    const costCredits = marketing.sessionCredits();
    let productionId: string;
    try {
      ({ productionId } = await saveDraft(
        {
          files: marketing.files,
          productions: marketing.productions,
          store: marketing.store,
          now: marketing.now ?? (() => new Date()),
          maxDraftsPerDay: grant.brand.cadence?.maxDraftsPerDay ?? PRODUCT_MARKETING_DEFAULT_MAX_DRAFTS_PER_DAY,
        },
        {
          productId: grant.productId,
          productName: grant.productName,
          runId: grant.runId,
          runFolder: grant.runFolder,
          ...(grant.state.supersedes ? { supersedes: grant.state.supersedes } : {}),
          ...(costCredits === undefined ? {} : { costCredits }),
        },
        draft
      ));
    } catch (error) {
      // The runner words the run's outcome from this when the model then skips the rest and finishes.
      grant.state.saveError = await scrub(error, grant);
      throw error;
    }
    delete grant.state.saveError;
    grant.state.savedAny = true;
    if (parsed.item.kind === 'commit') grant.state.savedShas.push(parsed.item.sha.toLowerCase());
    delete grant.state.supersedes;
    return `Saved the draft as Production ${productionId}; it is waiting for review.`;
  }
);

const skippedEntry = z
  .object({
    ref: z.string().trim().min(1).max(200),
    reason: z.enum(SKIP_REASONS),
    note: z.string().trim().min(1).max(300),
  })
  .strict();

const finishInput = z.object({ skipped: z.array(skippedEntry).max(100) }).strict();

/**
 * An entry whose note blames the daily cap is not a skip: the item stays for the next run, so it is
 * dropped here rather than failing the whole call and costing the model its finish.
 */
function withoutCapHeldBack(skipped: readonly z.infer<typeof skippedEntry>[]): {
  kept: z.infer<typeof skippedEntry>[];
  dropped: string[];
} {
  const kept = skipped.filter(entry => !isHeldBackByCap(entry.note));
  const dropped = skipped.filter(entry => isHeldBackByCap(entry.note)).map(entry => entry.ref);
  return { kept, dropped };
}

export const marketingFinishRun = marketingTool(
  schema(
    'marketing_finish_run',
    'End the run: list each candidate you chose not to make a post about, with a reason. Do not list an item ' +
      'held back by the daily cap; it stays for the next run.',
    {
      skipped: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: 'The commit sha or feature name.' },
            reason: { type: 'string', enum: SKIP_REASONS },
            note: { type: 'string', description: 'One line on why.' },
          },
          required: ['ref', 'reason', 'note'],
        },
      },
    },
    ['skipped']
  ),
  'Finish the marketing run',
  async (input, { grant, runFinished }) => {
    const { kept: skipped, dropped } = withoutCapHeldBack(parseInput(finishInput, input).skipped);
    grant.state.skipped.push(...skipped.map(entry => ({ ref: entry.ref, reason: `${entry.reason}: ${entry.note}` })));
    const commits = (grant.state.candidates ?? []).flatMap(candidate =>
      candidate.kind === 'commit' ? [candidate.sha] : []
    );
    const { cursorSha } = decideCursor({
      ...(grant.state.headSha === undefined ? {} : { headSha: grant.state.headSha }),
      commitCandidatesNewestFirst: commits,
      savedShas: grant.state.savedShas,
      skipped: grant.state.skipped,
    });
    const cursor = cursorSha ? `The cursor can move to ${cursorSha}.` : 'The cursor stays where it is.';
    grant.state.finished = true;
    runFinished(grant);
    const droppedNote =
      dropped.length > 0
        ? ` Not recorded as skipped, because the daily cap holds an item back for the next run rather than skipping it: ${dropped.join(', ')}.`
        : '';
    return (
      `Run finished: ${grant.state.savedShas.length} commit draft(s) saved, ${grant.state.skipped.length} item(s) ` +
      `skipped.${droppedNote} ${cursor} The run has ended: write a short summary and call no more tools.`
    );
  }
);

/** In the order the run uses them. */
export const MARKETING_TOOLS: readonly ToolDefinition[] = [
  marketingCandidates,
  marketingBootApp,
  marketingCapture,
  marketingVoice,
  marketingMusic,
  marketingCheck,
  marketingRender,
  marketingSnapshot,
  marketingSaveDraft,
  marketingFinishRun,
];
