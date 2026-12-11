import { realpath } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import type { ProductBrandFrontmatter } from '@bike4mind/common';
import { isLocalUrl, normalizeUrl } from '@shared/browserUrl';
import type { MarketingCommandSet } from '@shared/marketing';
import type { FilesApiClient } from '../files/FilesApiClient';
import type { MediaApiClient } from '../media/MediaApiClient';
import type { ProductionsClient } from '../productions/ProductionsClient';
import { findPatchText, parsePatch } from '../tools/patch';
import { physicalTarget } from '../tools/paths';
import type { MarketingCandidate } from './candidates';
import type { MarketingStore } from './MarketingStore';
import type { MusicBedClient } from './music';
import type { readProjectEnv } from './projectEnv';
import type { ExecFn, Toolchain } from './toolchain';

/** Every marketing tool; kept here so the grant check does not load the tools themselves. */
export const MARKETING_TOOL_NAMES = [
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
] as const;
export type MarketingToolName = (typeof MARKETING_TOOL_NAMES)[number];

/**
 * What the run's tools record as they go. The runner teardown reads it to decide the outcome and
 * the cursor; nothing here is persisted by the tools themselves (F3).
 */
export type MarketingRunScratch = {
  headSha?: string;
  candidates?: MarketingCandidate[];
  savedAny: boolean;
  /** Commit shas of the drafts saved this run, for decideCursor. */
  savedShas: string[];
  skipped: { ref: string; reason: string }[];
  /** The latest marketing_save_draft failure this run, scrubbed; cleared by the next save that works. */
  saveError?: string;
  bootedProcessId?: string;
  /** Set on a redo run; cleared once the redo is saved. */
  supersedes?: { id: string; depth: number; note: string };
  /** Set by marketing_finish_run: the run has ended and every marketing tool refuses from then on. */
  finished?: boolean;
  /** Set once marketing_music has put the brand's bed in the run folder; later calls only re-time it. */
  musicReady?: boolean;
};

/**
 * Per-run tool counters, each bumped before the call it counts so a failing loop still reaches its cap.
 * `music` counts music beds generated, not marketing_music calls: a kept or owned bed costs nothing.
 */
export type MarketingRunCounters = {
  boots: number;
  captures: number;
  voice: number;
  checks: number;
  renders: number;
  music: number;
};

export function emptyRunCounters(): MarketingRunCounters {
  return { boots: 0, captures: 0, voice: 0, checks: 0, renders: 0, music: 0 };
}

/**
 * One marketing run's standing approval, held by the runner for exactly one session. `brand` and
 * `commands` are the snapshot taken when the run started: no tool reads a command from the brand file.
 */
export interface MarketingGrant {
  sessionId: string;
  productId: string;
  productName: string;
  runId: string;
  /** The product's real root. */
  root: string;
  /** `<userData>/marketing/<productId>/<runId>`, the only folder the grant lets the session write to. */
  runFolder: string;
  brand: ProductBrandFrontmatter;
  commands: MarketingCommandSet;
  counters: MarketingRunCounters;
  state: MarketingRunScratch;
}

/** The app services the marketing tools call, shared by every run. */
export type MarketingServices = {
  files: Pick<FilesApiClient, 'upload'>;
  productions: Pick<ProductionsClient, 'create' | 'update'>;
  media: Pick<MediaApiClient, 'synthesizeSpeech'> & MusicBedClient;
  store: Pick<MarketingStore, 'appendDraft' | 'current'>;
  toolchain: Toolchain;
  exec: ExecFn;
  readEnv: typeof readProjectEnv;
  /** Credits this run's session has spent so far, for the draft's cost line. */
  sessionCredits(): number | undefined;
  /** marketing_finish_run was called under `grant`: the runner ends that run now, not when its turn ends. */
  runFinished(grant: MarketingGrant): void;
  now?: () => Date;
};

/** What every marketing tool call gets: the session's grant and the shared services. */
export type MarketingToolContext = MarketingServices & { grant: MarketingGrant };

/** What ChatService asks about a session. Implemented by the runner (Task 16). */
export interface MarketingGrants {
  grantFor(sessionId: string): MarketingGrant | undefined;
  /** Absent when signed out: the tools then refuse. */
  services(): MarketingServices | undefined;
}

export function emptyRunScratch(): MarketingRunScratch {
  return { savedAny: false, savedShas: [], skipped: [] };
}

export function isMarketingToolName(name: string): name is MarketingToolName {
  return (MARKETING_TOOL_NAMES as readonly string[]).includes(name);
}

export type GrantedCall = {
  sessionId: string;
  name: string;
  input: Record<string, unknown>;
  /** Where a relative path resolves, as the write tools resolve it. */
  workingDirectory?: string;
  /** The session's active tab, for the browser tools that act on it. */
  currentPageUrl?: string;
};

function isStrictlyInside(root: string, candidate: string): boolean {
  return candidate.startsWith(root + sep);
}

/**
 * Every target lands strictly inside the real run folder, each symlink (dangling ones too) followed.
 * A relative path resolves against `base` exactly as resolveWithinRoots does; with no working
 * directory the write tools would resolve against process.cwd(), so only absolute paths are covered.
 */
async function allInsideRunFolder(
  grant: MarketingGrant,
  base: string | undefined,
  paths: readonly string[]
): Promise<boolean> {
  if (paths.length === 0) return false;
  try {
    // grant.runFolder is a real path; one that no longer is (replaced by a link) covers nothing.
    const root = await realpath(grant.runFolder);
    if (root !== resolve(grant.runFolder)) return false;
    for (const path of paths) {
      const lexical = isAbsolute(path) ? resolve(path) : base ? resolve(base, path) : null;
      if (lexical === null) return false;
      const physical = await physicalTarget(lexical);
      if (!isStrictlyInside(root, physical)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function patchTargets(input: Record<string, unknown>): string[] | null {
  const text = findPatchText(input);
  if (text === undefined) return null;
  try {
    return parsePatch(text).flatMap(op => [op.path, ...(op.kind === 'update' && op.moveTo ? [op.moveTo] : [])]);
  } catch {
    return null;
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** True for a local url on the brand's own `run.url` origin; another localhost port is another app. */
function onAppOrigin(grant: MarketingGrant, url: string | undefined): boolean {
  if (!url || !isLocalUrl(grant.brand.run.url) || !isLocalUrl(url)) return false;
  const app = originOf(grant.brand.run.url);
  return app !== null && originOf(url) === app;
}

function navigationTarget(input: Record<string, unknown>): string | undefined {
  if (typeof input.url !== 'string') return undefined;
  try {
    return normalizeUrl(input.url);
  } catch {
    return undefined;
  }
}

/**
 * The browser tools the grant may cover, by name. Not browser_evaluate (script can reach anywhere),
 * browser_back (history can step off the origin) or any tool added later until it is listed here.
 */
const COVERED_PAGE_TOOLS: ReadonlySet<string> = new Set([
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_press',
  'browser_scroll',
  'browser_screenshot',
]);

/** Every tool name marketingGrantCovers can ever answer yes for; it checks this first. */
const GRANT_COVERABLE_TOOLS: ReadonlySet<string> = new Set([
  ...MARKETING_TOOL_NAMES,
  'file_write',
  'file_edit',
  'apply_patch',
  'browser_navigate',
  'browser_tabs',
  ...COVERED_PAGE_TOOLS,
]);

/**
 * Ungated reads the run prompts rely on ("read the product's repository freely", reuse
 * `previous/`). The grant never sees them because they ask nobody; they send nothing anywhere
 * (`skill` only returns a skill's text).
 */
const MARKETING_READ_TOOLS: ReadonlySet<string> = new Set(['file_read', 'glob_files', 'grep_search', 'skill']);

/**
 * The only tools a session holding a grant is offered or may call: what the grant can cover plus
 * the reads above. toolsForRequest filters to it and ChatService refuses any other name, so the
 * run has no shell, web, MCP, messaging or other outbound tool at all.
 */
export const MARKETING_RUN_TOOLS: ReadonlySet<string> = new Set([...GRANT_COVERABLE_TOOLS, ...MARKETING_READ_TOOLS]);

export function isMarketingRunTool(name: string): boolean {
  return MARKETING_RUN_TOOLS.has(name);
}

/** Whether marketingGrantCovers can ever cover `name`; a run's other tools are the ungated reads. */
export function grantCanCover(name: string): boolean {
  return GRANT_COVERABLE_TOOLS.has(name);
}

/** The tool error for a call a marketing run may not make; it is never put to the user as a card. */
export const MARKETING_TOOL_REFUSAL = 'Marketing runs cannot use this tool.';

function coversBrowser(grant: MarketingGrant, call: GrantedCall): boolean {
  if (call.name === 'browser_navigate') return onAppOrigin(grant, navigationTarget(call.input));
  if (call.name === 'browser_tabs') return call.input.action === 'list' && onAppOrigin(grant, call.currentPageUrl);
  return COVERED_PAGE_TOOLS.has(call.name) && onAppOrigin(grant, call.currentPageUrl);
}

/**
 * Whether the run's grant lets `call` through without a card. Deliberately narrow: no shell
 * command ever (marketing_boot_app is the only path that runs the approved commands), writes only
 * inside the run folder and the browser only on the product's own local origin. Music comes only from
 * marketing_music, which caps its own generation.
 * ChatService asks this after the deny rules and the hard floor, never instead of them, and refuses
 * a gated call it does not cover rather than showing a card.
 */
export async function marketingGrantCovers(grant: MarketingGrant, call: GrantedCall): Promise<boolean> {
  if (call.sessionId !== grant.sessionId || !GRANT_COVERABLE_TOOLS.has(call.name)) return false;
  if (isMarketingToolName(call.name)) return true;
  const base = call.workingDirectory;
  switch (call.name) {
    case 'file_write':
    case 'file_edit':
      return typeof call.input.path === 'string' && allInsideRunFolder(grant, base, [call.input.path]);
    case 'apply_patch': {
      const targets = patchTargets(call.input);
      return targets !== null && allInsideRunFolder(grant, base, targets);
    }
    default:
      return coversBrowser(grant, call);
  }
}
