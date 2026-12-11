import { randomBytes } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import {
  PRODUCT_BRAND_FILE_PATH,
  PRODUCT_MARKETING_DEFAULT_MAX_DRAFTS_PER_DAY,
  type ProductBrandFrontmatter,
  type StudioCompositionResponse,
} from '@bike4mind/common';
import type { ChatSessionSummary } from '@shared/chat';
import { MARKETING_COMMANDS_CHANGED_MESSAGE } from '@shared/marketing';
import type {
  MarketingCommandSet,
  MarketingProduct,
  MarketingProductStatus,
  MarketingResult,
  MarketingState,
} from '@shared/marketing';
import type { BrowserManager } from '../browser/BrowserManager';
import type { AutomaticTurnResult, AutomaticTurnSettlement, ChatService } from '../ChatService';
import type { FilesApiClient } from '../files/FilesApiClient';
import type { MediaApiClient } from '../media/MediaApiClient';
import { ProductionsError, type ProductionsClient } from '../productions/ProductionsClient';
import type { BackgroundProcessRegistry } from '../tools/BackgroundProcessRegistry';
import { saveApprovedFiles } from './approvedFiles';
import { loadProductBrand } from './brand';
import {
  MAX_DID_YOU_KNOW_PER_DAY,
  MAX_REDOS,
  RUN_INTERVAL_MS,
  RUN_WALL_CLOCK_MS,
  automaticRunAllowed,
  didYouKnowToday,
  draftsToday,
  manualRunAllowed,
  redoAllowed,
  type LedgerDraft,
  type ProductLedger,
} from './caps';
import { commandSetFor, commandSetHash } from './commandSet';
import {
  emptyRunCounters,
  emptyRunScratch,
  type MarketingGrant,
  type MarketingGrants,
  type MarketingRunScratch,
  type MarketingServices,
} from './grant';
import { productIdFor, type MarketingRunRecord, type MarketingStore, type MarketingStoreState } from './MarketingStore';
import type { MusicBedClient } from './music';
import type { DiscoveredProduct } from './products';
import { readProjectEnv } from './projectEnv';
import { redoPrompt, runPrompt, setupPrompt } from './prompts';
import { copyPreviousAssets, createRunFolder, pruneRunFolders } from './runFolders';
import { decideCursor } from './saveDraft';
import { seedStarterCompositions } from './starter';
import type { ExecFn, Toolchain } from './toolchain';

/**
 * After a run ends, the next tick comes this soon (ms) rather than a full interval later, so the
 * other products are not starved (a tick that found a run going starts nothing); the per-product
 * interval cap still holds.
 */
export const FOLLOW_UP_TICK_MS = 60_000;
/**
 * After marketing_finish_run the run is over, but its turn still writes a closing summary; a turn
 * still open this long (ms) after that is stopped, so it never waits on anything unattended.
 */
export const FINISHED_TURN_GRACE_MS = 2 * 60_000;
const WAITING_PAGE_SIZE = 50;

export const MARKETING_OFF_MESSAGE = 'Product marketing is off.';
const BUSY_MESSAGE = 'Another marketing run is in progress. Try again when it finishes.';
const SIGNED_OUT_MESSAGE = 'Sign in to Bike4Mind first.';
const NOT_WAITING_MESSAGE = 'This draft is no longer waiting for review.';
const PERSIST_FAILED_MESSAGE =
  'Desktop could not save the marketing state, so automatic runs wait until it can. Check free disk space.';

const CAP_MESSAGES = {
  'daily-cap': "This product already has today's drafts.",
  backoff: 'The last run failed; automatic runs are waiting before trying again.',
  interval: 'This product had an automatic run recently.',
} as const;

/** The signed-in services a run and a review decision need. */
export type MarketingConnection = {
  files: Pick<FilesApiClient, 'upload' | 'get'>;
  productions: Pick<ProductionsClient, 'create' | 'update' | 'get' | 'list'>;
  media: Pick<MediaApiClient, 'synthesizeSpeech' | 'openVideoDownload'> & MusicBedClient;
};

export type MarketingRunnerDeps = {
  store: MarketingStore;
  chat: Pick<ChatService, 'createCodeSession' | 'startAutomaticTurn' | 'stop' | 'setApprovalMode' | 'deleteSession'>;
  background: Pick<BackgroundProcessRegistry, 'killSession'>;
  /** The run session's browser tabs close with the run. */
  browser: Pick<BrowserManager, 'closeSession'>;
  discover: () => Promise<DiscoveredProduct[]>;
  toolchain: Toolchain;
  exec: ExecFn;
  /** `<userData>/marketing`: run folders live in `<productId>/<runId>/` under it. */
  runFolderRoot: string;
  downloadsDirectory: () => string;
  reveal: (path: string) => void;
  /** Opens a file with the OS default app (Electron's shell.openPath); resolves to an error text, or '' on success. */
  openPath: (path: string) => Promise<string>;
  now: () => Date;
  setTimer: typeof setTimeout;
  clearTimer: typeof clearTimeout;
  onState: (state: MarketingState) => void;
  /** Null while signed out. */
  connection: () => MarketingConnection | null;
  logger: { warn(message: string): void };
};

type RunTrigger = 'automatic' | 'manual';

type RedoRequest = { production: StudioCompositionResponse; entry: LedgerDraft; note: string };

type RunRequest = { productId: string; trigger: RunTrigger; note?: string; redo?: RedoRequest };

type PreparedRun = {
  request: RunRequest;
  realRoot: string;
  brand: ProductBrandFrontmatter;
  brandBody: string;
  commands: MarketingCommandSet;
  ledger: ProductLedger;
  maxDraftsPerDay: number;
};

type ActiveRun = {
  productId: string;
  sessionId: string;
  startedAt: Date;
  trigger: RunTrigger;
  redo: boolean;
  grant: MarketingGrant;
  wallClock?: ReturnType<typeof setTimeout>;
  credits?: number;
  ending: boolean;
  /** The run's own automatic turn has ended (see turnSettled). */
  turnSettled: boolean;
};

/** How a run ended: its scratch decides the outcome unless it `failed`. */
type RunEnding = { kind: 'finished' } | { kind: 'turn-ended' } | { kind: 'failed'; message: string };

type StartingLock = { kind: 'starting'; productId: string; startedAt: Date; announced: boolean; cancelled: boolean };
type RunLock = StartingLock | { kind: 'running'; run: ActiveRun };

const refuse = (message: string): { ok: false; message: string } => ({ ok: false, message });

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The lead of an outcome message when a save failed this run and none has worked since, else empty. */
function saveFailure(state: MarketingRunScratch): string {
  return state.saveError === undefined ? '' : `A draft failed to save: ${state.saveError.replace(/\.\s*$/, '')}. `;
}

function newRunId(now: Date): string {
  return `${now
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14)}-${randomBytes(3).toString('hex')}`;
}

/** The product name a draft stores in `source.product` (the server caps it at 80). */
export function storedProductName(name: string): string {
  return name.slice(0, 80);
}

function maxDraftsFor(brand: ProductBrandFrontmatter | undefined): number {
  return brand?.cadence?.maxDraftsPerDay ?? PRODUCT_MARKETING_DEFAULT_MAX_DRAFTS_PER_DAY;
}

function emptyLedger(): ProductLedger {
  return { drafts: [], consecutiveFailures: 0 };
}

/** The failure a run records when its turn ended before marketing_finish_run; undefined lets its scratch decide. */
function turnEndFailure(settlement: AutomaticTurnSettlement): string | undefined {
  switch (settlement.outcome) {
    case 'completed':
      return undefined;
    case 'aborted':
      return "The run's turn was stopped before it called marketing_finish_run.";
    case 'failed':
    case 'expired':
      return `The model turn failed: ${settlement.error?.trim() || 'no reason was given'}`;
  }
}

/**
 * The product marketing scheduler and run lifecycle, and the MarketingGrants ChatService asks.
 * One run at a time across all products. Each run is a fresh Code session on the product holding
 * a grant for exactly its run folder and its approved commands; the run's end (marketing_finish_run,
 * its automatic turn ending, the wall-clock cap, a stop, sign-out or quit) always goes through
 * `endRun`, the only caller of MarketingStore.recordRun.
 */
export class MarketingRunner implements MarketingGrants {
  private lock: RunLock | null = null;
  /** What the last full state read from disk and the server; see pushState. */
  private lastScan?: { discovered: DiscoveredProduct[]; waiting: ReadonlyMap<string, number> };
  private pushSequence = 0;
  private readonly grants = new Map<string, MarketingGrant>();
  private started = false;
  private tickTimer: ReturnType<typeof setTimeout> | undefined;
  private nextTickAt: Date | null = null;
  private toolchainProblems: string[] = [];
  /**
   * Finished runs whose turn is still writing its summary, by session: the grant stays (refusing
   * every marketing tool, see MarketingRunScratch.finished) so the session keeps the run's narrow
   * tool set until the turn ends or FINISHED_TURN_GRACE_MS stops it.
   */
  private readonly lingering = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: MarketingRunnerDeps) {}

  // --- MarketingGrants ---

  grantFor(sessionId: string): MarketingGrant | undefined {
    return this.grants.get(sessionId);
  }

  services(): MarketingServices | undefined {
    const connection = this.deps.connection();
    if (!connection) return undefined;
    return {
      files: connection.files,
      productions: connection.productions,
      media: connection.media,
      store: this.deps.store,
      toolchain: this.deps.toolchain,
      exec: this.deps.exec,
      readEnv: readProjectEnv,
      sessionCredits: () => this.activeRun()?.credits,
      runFinished: grant => this.runFinished(grant),
      now: this.deps.now,
    };
  }

  // --- Scheduler ---

  /**
   * No-op unless the experiment is on and the user is signed in (sign-in starts it again). Prunes old
   * run folders, runs a catch-up tick, then ticks every interval.
   */
  async start(): Promise<void> {
    if (!this.experimentEnabled() || this.started || !this.deps.connection()) return;
    this.started = true;
    await this.tick();
  }

  /** Clears the timers and ends the active run as failed, revoking its grant and stopping its processes. */
  async stop(): Promise<void> {
    this.started = false;
    this.disarm();
    const lock = this.lock;
    if (lock?.kind === 'starting') lock.cancelled = true;
    if (lock?.kind === 'running') {
      this.deps.chat.stop(lock.run.sessionId);
      await this.endRun(lock.run, { kind: 'failed', message: 'Desktop stopped the run before it finished.' });
    }
    for (const sessionId of [...this.lingering.keys()]) {
      this.deps.chat.stop(sessionId);
      this.releaseGrant(sessionId);
    }
    this.pushState();
  }

  private disarm(): void {
    if (this.tickTimer !== undefined) this.deps.clearTimer(this.tickTimer);
    this.tickTimer = undefined;
    this.nextTickAt = null;
  }

  private arm(delayMs: number): void {
    this.disarm();
    this.nextTickAt = new Date(this.deps.now().getTime() + delayMs);
    this.tickTimer = this.deps.setTimer(() => void this.tick(), delayMs);
  }

  private async tick(): Promise<void> {
    if (!this.started) return;
    this.arm(RUN_INTERVAL_MS);
    try {
      const active = this.activeRun();
      await pruneRunFolders(this.deps.runFolderRoot, this.deps.now(), active ? [active.grant.runFolder] : [], message =>
        this.deps.logger.warn(message)
      );
      await this.runNextAutomatic();
    } catch (error) {
      this.deps.logger.warn(`MARKETING: the scheduled run failed to start: ${messageOf(error)}`);
    }
    this.pushState();
  }

  /** Starts the first product whose automatic run is allowed, least recently run first. */
  private async runNextAutomatic(): Promise<void> {
    if (this.lock || !this.experimentEnabled()) return;
    if (this.deps.store.lastWriteFailed()) {
      await this.deps.store.retryPersist();
      if (this.deps.store.lastWriteFailed()) {
        this.deps.logger.warn('MARKETING: skipping automatic runs until the marketing state can be saved');
        return;
      }
    }
    const stored = this.deps.store.current();
    const lastRun = (id: string) => stored.products[id]?.ledger.lastAutomaticRunAt ?? '';
    const products = (await this.deps.discover())
      .filter(product => stored.products[product.id]?.enabled)
      .sort((left, right) => lastRun(left.id).localeCompare(lastRun(right.id)));
    for (const product of products) {
      const result = await this.startRun({ productId: product.id, trigger: 'automatic' });
      if (result.ok || this.lock) return;
    }
  }

  // --- Runs ---

  async makePosts(productId: string, note?: string): Promise<MarketingResult> {
    if (!this.experimentEnabled()) return refuse(MARKETING_OFF_MESSAGE);
    return this.startRun({ productId, trigger: 'manual', ...(note?.trim() ? { note } : {}) });
  }

  async redo(productionId: string, note: string): Promise<MarketingResult> {
    if (!this.experimentEnabled()) return refuse(MARKETING_OFF_MESSAGE);
    const connection = this.deps.connection();
    if (!connection) return refuse(SIGNED_OUT_MESSAGE);
    let production: StudioCompositionResponse;
    try {
      production = await connection.productions.get(productionId);
    } catch (error) {
      if (error instanceof ProductionsError && error.kind === 'not-found') {
        return refuse('That draft no longer exists, so it cannot be redone.');
      }
      return refuse(messageOf(error));
    }
    if (!production.source) return refuse('Only a product marketing draft can be redone.');
    if (production.review?.status !== 'needs_review') return refuse(NOT_WAITING_MESSAGE);
    const located = this.ledgerEntry(productionId);
    if (!located) return refuse('This draft was not made on this computer, so it cannot be redone here.');
    if (!redoAllowed(located.entry.chainDepth)) {
      return refuse(`This draft has already been redone ${MAX_REDOS} times, the most allowed.`);
    }
    return this.startRun({
      productId: located.productId,
      trigger: 'manual',
      redo: { production, entry: located.entry, note },
    });
  }

  private ledgerEntry(productionId: string): { productId: string; entry: LedgerDraft } | undefined {
    for (const [productId, record] of Object.entries(this.deps.store.current().products)) {
      const entry = record.ledger.drafts.find(draft => draft.productionId === productionId);
      if (entry) return { productId, entry };
    }
    return undefined;
  }

  private async startRun(request: RunRequest): Promise<MarketingResult> {
    if (this.lock) return refuse(BUSY_MESSAGE);
    const starting: StartingLock = {
      kind: 'starting',
      productId: request.productId,
      startedAt: this.deps.now(),
      // A click shows "Starting" through the slow checks; an automatic attempt stays quiet until it launches.
      announced: request.trigger === 'manual',
      cancelled: false,
    };
    this.lock = starting;
    if (starting.announced) this.pushState();
    try {
      const prepared = await this.prepareRun(request);
      if (!prepared.ok) return prepared;
      if (starting.cancelled) return refuse('The run was stopped before it started.');
      return await this.launch(prepared.run, starting);
    } catch (error) {
      this.deps.logger.warn(`MARKETING: a run could not start: ${messageOf(error)}`);
      return refuse(`The run could not start: ${messageOf(error)}`);
    } finally {
      if (this.lock === starting) {
        this.lock = null;
        if (starting.announced) this.pushState();
      }
    }
  }

  /** Every check a run must pass before anything is created: nothing here starts a process or a session. */
  private async prepareRun(
    request: RunRequest
  ): Promise<{ ok: true; run: PreparedRun } | { ok: false; message: string }> {
    // Not a failure: nothing was tried, so no backoff and no recorded run.
    if (!this.deps.connection()) return refuse(SIGNED_OUT_MESSAGE);
    const stored = this.deps.store.current();
    if (!stored.experimentEnabled) return refuse(MARKETING_OFF_MESSAGE);
    const record = stored.products[request.productId];
    if (!record) return refuse('This product is not set up for marketing yet.');
    if (!record.enabled) return refuse('Product marketing is paused for this product.');
    const product = (await this.deps.discover()).find(candidate => candidate.id === request.productId);
    if (!product) return refuse('This product is no longer a trusted project with a brand file.');
    const realRoot = await this.verifiedRoot(request.productId, product.root, stored);
    const loaded = await loadProductBrand(realRoot);
    if (!loaded.ok) return refuse(`Fix the brand file first: ${loaded.errors.join('; ')}`);

    // Recomputed from the brand file as it is now; the stored hash alone proves nothing about it.
    const commands = commandSetFor(loaded.brand, this.deps.toolchain.invocations());
    const approval = record.approved;
    if (!approval) return refuse("Approve this product's commands before it can run.");
    if (commandSetHash(commands) !== approval.hash || commandSetHash(approval.commands) !== approval.hash) {
      return refuse("This product's commands changed since you approved them. Review and approve them again.");
    }

    if (request.trigger === 'automatic' && this.deps.store.lastWriteFailed()) return refuse(PERSIST_FAILED_MESSAGE);
    const maxDraftsPerDay = maxDraftsFor(loaded.brand);
    const now = this.deps.now();
    // A redo replaces a draft already counted today: redo() checked its redo cap, the global lock still holds.
    if (!request.redo) {
      const caps =
        request.trigger === 'automatic'
          ? automaticRunAllowed(record.ledger, now, maxDraftsPerDay)
          : manualRunAllowed(record.ledger, now, maxDraftsPerDay);
      if (!caps.ok) return refuse(CAP_MESSAGES[caps.reason]);
    }

    const report = await this.deps.toolchain.preflight();
    this.toolchainProblems = report.ok ? [] : report.problems;
    if (!report.ok) return refuse(`The video toolchain is not ready: ${report.problems.join(' ')}`);

    return {
      ok: true,
      run: {
        request,
        realRoot,
        brand: loaded.brand,
        brandBody: loaded.body,
        commands,
        ledger: record.ledger,
        maxDraftsPerDay,
      },
    };
  }

  private async launch(prepared: PreparedRun, starting: StartingLock): Promise<MarketingResult> {
    const { request, brand } = prepared;
    const startedAt = this.deps.now();
    const runId = newRunId(startedAt);
    const runFolder = await createRunFolder(this.deps.runFolderRoot, request.productId, runId);
    const previousCopied = request.redo
      ? await copyPreviousAssets(
          this.deps.runFolderRoot,
          request.productId,
          request.redo.production.source?.runId ?? '',
          runFolder
        )
      : false;
    // A redo with its earlier compositions in previous/ edits those instead.
    if (!previousCopied) await seedStarterCompositions(runFolder);

    const created = await this.deps.chat.createCodeSession({ directory: prepared.realRoot, workspace: false });
    if (!created.ok) {
      await this.record(request.productId, request.trigger, `The run's session could not be created: ${created.error}`);
      return refuse(`The run could not start: ${created.error}`);
    }
    const sessionId = created.session.id;
    // Explicitly 'ask': the grant is the only standing approval, never the user's auto mode.
    try {
      await this.deps.chat.setApprovalMode(sessionId, 'ask');
    } catch (error) {
      await this.removeSession(sessionId);
      await this.record(
        request.productId,
        request.trigger,
        `The run's session could not be set up: ${messageOf(error)}`
      );
      return refuse(`The run could not start: ${messageOf(error)}`);
    }

    const productName = storedProductName(brand.name);
    const grant: MarketingGrant = {
      sessionId,
      productId: request.productId,
      productName,
      runId,
      root: prepared.realRoot,
      runFolder,
      brand,
      commands: prepared.commands,
      counters: emptyRunCounters(),
      state: {
        ...emptyRunScratch(),
        ...(request.redo
          ? {
              supersedes: {
                id: request.redo.production.id,
                depth: request.redo.entry.chainDepth,
                note: request.redo.note,
              },
            }
          : {}),
      },
    };
    const run: ActiveRun = {
      productId: request.productId,
      sessionId,
      startedAt,
      trigger: request.trigger,
      redo: request.redo !== undefined,
      grant,
      ending: false,
      turnSettled: false,
    };
    if (starting.cancelled) {
      await this.removeSession(sessionId);
      await this.record(request.productId, request.trigger, 'Desktop stopped the run before it started.');
      return refuse('The run was stopped before it started.');
    }
    this.grants.set(sessionId, grant);
    this.lock = { kind: 'running', run };
    run.wallClock = this.deps.setTimer(() => void this.expire(run), RUN_WALL_CLOCK_MS);
    this.pushState();

    const text = request.redo
      ? this.redoText(prepared, request.redo, runFolder, previousCopied)
      : runPrompt({
          productName,
          brandBody: prepared.brandBody,
          remainingDrafts: prepared.maxDraftsPerDay - draftsToday(prepared.ledger, startedAt),
          didYouKnowLeft: didYouKnowToday(prepared.ledger, startedAt) < MAX_DID_YOU_KNOW_PER_DAY,
          music: prepared.brand.music !== undefined,
          ...(request.note ? { note: request.note } : {}),
          runFolder,
        });
    const summary = request.redo ? `${productName}, redo of "${request.redo.production.title}"` : productName;
    let accepted: AutomaticTurnResult;
    try {
      accepted = await this.deps.chat.startAutomaticTurn(
        sessionId,
        text,
        { kind: 'marketing-run', productId: request.productId, runId, summary },
        settlement => this.turnSettled(run, settlement)
      );
    } catch (error) {
      accepted = { ok: false, busy: false, error: messageOf(error) };
    }
    if (!accepted.ok) {
      run.turnSettled = true;
      await this.endRun(run, { kind: 'failed', message: `The run could not start: ${accepted.error}` });
      return refuse(`The run could not start: ${accepted.error}`);
    }
    // Stopped while the turn was being accepted: the stop came too early to reach the reply.
    if (run.ending) this.deps.chat.stop(sessionId);
    return { ok: true };
  }

  /** Nothing ran in it: remove the empty conversation rather than leave it in the sidebar. */
  private async removeSession(sessionId: string): Promise<void> {
    await this.deps.chat
      .deleteSession(sessionId)
      .catch(error => this.deps.logger.warn(`MARKETING: could not remove the unused session: ${messageOf(error)}`));
  }

  private redoText(prepared: PreparedRun, redo: RedoRequest, runFolder: string, previousCopied: boolean): string {
    const { production, entry } = redo;
    const source = production.source;
    const prompt = redoPrompt({
      productName: prepared.brand.name,
      previous: {
        id: production.id,
        title: production.title,
        angle: source?.angle ?? entry.angle,
        format: source?.format ?? 'video',
        source: source ? { ...source } : {},
        ...(entry.feature ? { featureName: entry.feature } : {}),
      },
      note: redo.note,
      music: prepared.brand.music !== undefined,
      runFolder,
    });
    if (previousCopied) return prompt;
    return (
      `${prompt}\n\nNote: the earlier draft's files are no longer on this computer, so \`previous/\` is ` +
      'empty. Rebuild what the note needs from the product itself.'
    );
  }

  /** marketing_finish_run ends its run at once; the turn writing the summary is let finish (see `lingering`). */
  private runFinished(grant: MarketingGrant): void {
    const run = this.activeRun();
    if (!run || run.grant !== grant || run.ending) return;
    void this.endRun(run, { kind: 'finished' });
  }

  /**
   * The run's own automatic turn ended. Before marketing_finish_run that ends the run: failed for a
   * failed or stopped turn, by its scratch for one that completed. After it, the grant goes.
   */
  private turnSettled(run: ActiveRun, settlement: AutomaticTurnSettlement): void {
    run.turnSettled = true;
    if (run.ending) {
      this.releaseGrant(run.sessionId);
      return;
    }
    const failure = turnEndFailure(settlement);
    void this.endRun(run, failure === undefined ? { kind: 'turn-ended' } : { kind: 'failed', message: failure });
  }

  private releaseGrant(sessionId: string): void {
    const timer = this.lingering.get(sessionId);
    if (timer !== undefined) this.deps.clearTimer(timer);
    this.lingering.delete(sessionId);
    this.grants.delete(sessionId);
  }

  /** Keeps the active run's spent credits current, for the draft's cost line. */
  sessionSummary(summary: Pick<ChatSessionSummary, 'id' | 'totalCredits'>): void {
    const run = this.activeRun();
    if (run && summary.id === run.sessionId) run.credits = summary.totalCredits;
  }

  private async expire(run: ActiveRun): Promise<void> {
    if (run.ending) return;
    this.deps.chat.stop(run.sessionId);
    await this.endRun(run, {
      kind: 'failed',
      message: `The run reached its ${RUN_WALL_CLOCK_MS / 60_000}-minute limit and was stopped.`,
    });
  }

  /**
   * The single teardown: revoke the grant, stop the session's background processes, record the
   * outcome (backoff on failure, cursor only on success), release the lock. A run that finished
   * while its turn is still open keeps a refusing grant until that turn ends (see `lingering`).
   */
  private async endRun(run: ActiveRun, ending: RunEnding): Promise<void> {
    if (run.ending) return;
    run.ending = true;
    if (run.wallClock !== undefined) this.deps.clearTimer(run.wallClock);
    if (ending.kind === 'finished' && !run.turnSettled) {
      run.grant.state.finished = true;
      this.lingering.set(
        run.sessionId,
        this.deps.setTimer(() => {
          this.deps.chat.stop(run.sessionId);
          this.releaseGrant(run.sessionId);
        }, FINISHED_TURN_GRACE_MS)
      );
    } else {
      this.releaseGrant(run.sessionId);
    }
    try {
      await this.deps.background.killSession(run.sessionId);
    } catch (error) {
      this.deps.logger.warn(`MARKETING: could not stop the run's processes: ${messageOf(error)}`);
    }
    try {
      await this.deps.browser.closeSession(run.sessionId);
    } catch (error) {
      this.deps.logger.warn(`MARKETING: could not close the run's browser: ${messageOf(error)}`);
    }
    try {
      await this.deps.store.recordRun(run.productId, this.outcomeOf(run, ending));
    } catch (error) {
      this.deps.logger.warn(`MARKETING: could not record the run: ${messageOf(error)}`);
    }
    if (this.lock?.kind === 'running' && this.lock.run === run) this.lock = null;
    if (this.started) this.arm(FOLLOW_UP_TICK_MS);
    this.pushState();
  }

  private outcomeOf(run: ActiveRun, ending: RunEnding): MarketingRunRecord {
    const base = { at: this.deps.now().toISOString(), trigger: run.trigger };
    if (ending.kind === 'failed') return { ...base, kind: 'failed', message: ending.message };
    const { state } = run.grant;
    const unfinished = ending.kind === 'turn-ended' ? ' The run ended without calling marketing_finish_run.' : '';
    if (run.redo) {
      return state.savedAny
        ? { ...base, kind: 'saved' }
        : {
            ...base,
            kind: 'failed',
            message: `${saveFailure(state)}The redo finished without saving a draft.${unfinished}`,
          };
    }
    const commitsNewestFirst = (state.candidates ?? []).flatMap(candidate =>
      candidate.kind === 'commit' ? [candidate.sha] : []
    );
    const { cursorSha } = decideCursor({
      ...(state.headSha === undefined ? {} : { headSha: state.headSha }),
      commitCandidatesNewestFirst: commitsNewestFirst,
      savedShas: state.savedShas,
      skipped: state.skipped,
    });
    const cursor = cursorSha === undefined ? {} : { cursorSha };
    if (state.savedAny) return { ...base, kind: 'saved', ...cursor };
    // Every listed commit handled: the newest listed one, which is head unless the list was capped.
    const handledUpTo = commitsNewestFirst[0] ?? state.headSha;
    if (handledUpTo !== undefined && cursorSha === handledUpTo) {
      // A save that failed is not a skip: the run is retried with backoff and the cursor stays put.
      if (state.saveError !== undefined) {
        return {
          ...base,
          kind: 'failed',
          message: `${saveFailure(state)}${state.skipped.length} other item(s) skipped.${unfinished}`,
        };
      }
      return { ...base, kind: 'skipped', ...cursor, message: `${state.skipped.length} item(s) skipped, none saved.` };
    }
    return {
      ...base,
      kind: 'failed',
      message: `${saveFailure(state)}The run finished without saving a draft or giving a reason to skip every candidate.${unfinished}`,
    };
  }

  /** A failed outcome for a run that never got a session: same writer, same backoff. */
  private async record(productId: string, trigger: RunTrigger, message: string): Promise<void> {
    try {
      await this.deps.store.recordRun(productId, {
        at: this.deps.now().toISOString(),
        trigger,
        kind: 'failed',
        message,
      });
    } catch (error) {
      this.deps.logger.warn(`MARKETING: could not record the run: ${messageOf(error)}`);
    }
  }

  private activeRun(): ActiveRun | undefined {
    return this.lock?.kind === 'running' ? this.lock.run : undefined;
  }

  /** The run the renderer shows: an announced one still starting, or the one running. */
  private activeRunState(): MarketingState['activeRun'] {
    const lock = this.lock;
    if (lock?.kind === 'starting') {
      return lock.announced
        ? { status: 'starting', productId: lock.productId, startedAt: lock.startedAt.toISOString() }
        : null;
    }
    if (lock?.kind !== 'running') return null;
    const { run } = lock;
    return {
      status: 'running',
      productId: run.productId,
      sessionId: run.sessionId,
      startedAt: run.startedAt.toISOString(),
    };
  }

  // --- Review ---

  async decide(
    productionId: string,
    decision: 'approve' | 'reject',
    note?: string
  ): Promise<MarketingResult<{ folder?: string }>> {
    if (!this.experimentEnabled()) return refuse(MARKETING_OFF_MESSAGE);
    const connection = this.deps.connection();
    if (!connection) return refuse(SIGNED_OUT_MESSAGE);
    let production: StudioCompositionResponse;
    try {
      production = await connection.productions.get(productionId);
      if (production.review?.status !== 'needs_review') return refuse(NOT_WAITING_MESSAGE);
      await connection.productions.update(
        productionId,
        {
          review: {
            status: decision === 'approve' ? 'approved' : 'rejected',
            ...(note?.trim() ? { note } : {}),
            decidedAt: this.deps.now(),
          },
        },
        decision === 'approve' ? 'Approving the draft' : 'Rejecting the draft'
      );
    } catch (error) {
      if (error instanceof ProductionsError && error.kind === 'not-found')
        return refuse('That draft no longer exists.');
      return refuse(messageOf(error));
    } finally {
      this.pushState();
    }
    if (decision === 'reject') return { ok: true };
    try {
      const folder = await saveApprovedFiles(connection, production, this.deps.downloadsDirectory());
      this.deps.reveal(folder);
      return { ok: true, value: { folder } };
    } catch (error) {
      return refuse(`The draft is approved, but its files could not be saved: ${messageOf(error)}`);
    }
  }

  // --- Setup and approval ---

  /** An attended Code session on the product, seeded with the setup prompt. It never holds a grant. */
  async startSetup(productId: string): Promise<{ sessionId: string }> {
    this.requireExperiment();
    const product = await this.requireProduct(productId);
    const realRoot = await this.verifiedRoot(productId, product.root, this.deps.store.current());
    const report = await this.deps.toolchain.preflight();
    this.toolchainProblems = report.ok ? [] : report.problems;
    const created = await this.deps.chat.createCodeSession({ directory: realRoot, workspace: false });
    if (!created.ok) throw new Error(`The setup session could not be created: ${created.error}`);
    const sessionId = created.session.id;
    // Setup is attended, but the user's auto mode must not approve brand-file commands for them.
    try {
      await this.deps.chat.setApprovalMode(sessionId, 'ask');
    } catch (error) {
      await this.removeSession(sessionId);
      throw new Error(`The setup session could not be set up: ${messageOf(error)}`);
    }
    const name = product.brand?.name ?? basename(realRoot);
    const accepted = await this.deps.chat.startAutomaticTurn(
      sessionId,
      setupPrompt({
        ...(product.brand ? { productName: product.brand.name } : {}),
        root: realRoot,
        toolchainProblems: this.toolchainProblems,
      }),
      { kind: 'marketing-run', productId, runId: 'setup', summary: `Set up ${name} for marketing` }
    );
    if (!accepted.ok) this.deps.logger.warn(`MARKETING: the setup session did not start: ${accepted.error}`);
    return { sessionId };
  }

  /**
   * Opens the product's brand file. The path is built here from the verified real root, never taken
   * from the renderer, and refused unless the file exists and resolves inside that root.
   */
  async openBrandFile(productId: string): Promise<MarketingResult> {
    this.requireExperiment();
    try {
      const product = await this.requireProduct(productId);
      const realRoot = await this.verifiedRoot(productId, product.root, this.deps.store.current());
      const link = join(realRoot, PRODUCT_BRAND_FILE_PATH);
      const entry = await lstat(link).catch(() => null);
      if (!entry) return refuse('This product has no brand file yet. Use Set up to create one.');
      // openPath launches scripts and apps, so only the brand file itself opens: never a link to anything.
      if (entry.isSymbolicLink() || !entry.isFile()) {
        return refuse('The brand file is a link or not a regular file, so it was not opened.');
      }
      const file = await realpath(link);
      if (!file.startsWith(`${realRoot}${sep}`) || basename(file) !== basename(PRODUCT_BRAND_FILE_PATH)) {
        return refuse('The brand file is outside the product folder, so it was not opened.');
      }
      const failure = await this.deps.openPath(file);
      return failure ? refuse(`The brand file could not be opened: ${failure}`) : { ok: true };
    } catch (error) {
      return refuse(messageOf(error));
    }
  }

  /** The exact commands an approval would let a run execute, from the brand file as it is now. */
  async commandsFor(productId: string): Promise<MarketingCommandSet> {
    this.requireExperiment();
    const product = await this.requireProduct(productId);
    const realRoot = await this.verifiedRoot(productId, product.root, this.deps.store.current());
    const loaded = await loadProductBrand(realRoot);
    if (!loaded.ok) throw new Error(`Fix the brand file first: ${loaded.errors.join('; ')}`);
    return commandSetFor(loaded.brand, this.deps.toolchain.invocations());
  }

  /**
   * Records the command set and its hash, both computed from the brand file as it is now, only when
   * that hash is `shownHash`: the user approves the lines they were shown, never ones edited since.
   */
  async approveCommands(productId: string, shownHash: string): Promise<MarketingState> {
    this.requireExperiment();
    const product = await this.requireProduct(productId);
    const realRoot = await this.verifiedRoot(productId, product.root, this.deps.store.current());
    const loaded = await loadProductBrand(realRoot);
    if (!loaded.ok) throw new Error(`Fix the brand file first: ${loaded.errors.join('; ')}`);
    const commands = commandSetFor(loaded.brand, this.deps.toolchain.invocations());
    const hash = commandSetHash(commands);
    if (hash !== shownHash) {
      this.pushState();
      throw new Error(MARKETING_COMMANDS_CHANGED_MESSAGE);
    }
    await this.deps.store.setProduct(productId, {
      root: realRoot,
      approved: { hash, commands, approvedAt: this.deps.now().toISOString() },
    });
    return this.stateAndPush();
  }

  async setProductEnabled(productId: string, enabled: boolean): Promise<MarketingState> {
    this.requireExperiment();
    const product = await this.requireProduct(productId);
    const realRoot = await this.verifiedRoot(productId, product.root, this.deps.store.current());
    await this.deps.store.setProduct(productId, { root: realRoot, enabled });
    const run = this.activeRun();
    if (!enabled && run?.productId === productId) {
      this.deps.chat.stop(run.sessionId);
      await this.endRun(run, { kind: 'failed', message: 'You paused product marketing for this product.' });
    }
    return this.stateAndPush();
  }

  private async requireProduct(productId: string): Promise<DiscoveredProduct> {
    const product = (await this.deps.discover()).find(candidate => candidate.id === productId);
    if (!product) throw new Error('This product is no longer a trusted project with a brand file.');
    return product;
  }

  /**
   * The product's real root, refused unless it is the root `productId` names: an id is the digest
   * of its real root, and a stored product never changes root (a move is a new product, set up and
   * approved again).
   */
  private async verifiedRoot(productId: string, root: string, stored: MarketingStoreState): Promise<string> {
    const realRoot = await realpath(root);
    if (productIdFor(realRoot) !== productId) {
      throw new Error('This product is not where it was set up. Set it up again from its new place.');
    }
    const existing = stored.products[productId];
    if (existing && existing.root !== realRoot) {
      throw new Error('This product moved since it was set up. Set it up again from its new place.');
    }
    return realRoot;
  }

  // --- State ---

  private requireExperiment(): void {
    if (!this.experimentEnabled()) throw new Error(MARKETING_OFF_MESSAGE);
  }

  private experimentEnabled(): boolean {
    return this.deps.store.current().experimentEnabled;
  }

  /**
   * With a cached scan the answer is immediate and a rescan follows, pushed when it completes
   * unless a newer push superseded it; without one the full scan is awaited.
   */
  async state(): Promise<MarketingState> {
    if (!this.experimentEnabled() || !this.lastScan) return this.rescan();
    this.pushState({ pushCached: false });
    return this.assemble();
  }

  private async rescan(): Promise<MarketingState> {
    if (!this.experimentEnabled()) return this.assemble();
    const [discovered, waiting] = await Promise.all([this.deps.discover(), this.waitingCounts()]);
    this.lastScan = { discovered, waiting };
    return this.assemble();
  }

  /** The state from the last scan, with everything the runner holds in memory read fresh. */
  private assemble(): MarketingState {
    const stored = this.deps.store.current();
    const activeRun = this.activeRunState();
    if (!stored.experimentEnabled) return { experimentEnabled: false, products: [], activeRun };
    const { discovered, waiting } = this.lastScan ?? { discovered: [], waiting: new Map<string, number>() };
    return {
      experimentEnabled: true,
      products: discovered.map(product => this.describe(product, stored, waiting)),
      activeRun,
    };
  }

  private describe(
    product: DiscoveredProduct,
    stored: MarketingStoreState,
    waiting: ReadonlyMap<string, number>
  ): MarketingProduct {
    const record = stored.products[product.id];
    const { brand } = product;
    const ledger = record?.ledger ?? emptyLedger();
    const now = this.deps.now();
    const name = brand?.name ?? basename(product.root);
    const commands = brand ? commandSetFor(brand, this.deps.toolchain.invocations()) : undefined;
    const status = this.statusOf(product, record, commands, now);
    const persistFailed = this.deps.store.lastWriteFailed();
    return {
      id: product.id,
      root: product.root,
      name,
      enabled: record?.enabled ?? false,
      status,
      ...(record?.lastRun ? { lastRun: record.lastRun } : {}),
      nextRunAt: status === 'ready' ? this.nextRunAt(ledger, now, maxDraftsFor(brand)) : null,
      draftsWaiting: waiting.get(storedProductName(name)) ?? 0,
      draftsToday: draftsToday(ledger, now),
      maxDraftsPerDay: maxDraftsFor(brand),
      setupErrors: [
        ...product.brandErrors,
        ...this.toolchainProblems,
        ...(persistFailed ? [PERSIST_FAILED_MESSAGE] : []),
      ],
      ...(commands && (status === 'commands-unapproved' || status === 'commands-changed')
        ? { pendingApproval: { commands, hash: commandSetHash(commands), runsOutsideSandbox: true as const } }
        : {}),
    };
  }

  private statusOf(
    product: DiscoveredProduct,
    record: MarketingStoreState['products'][string] | undefined,
    commands: MarketingCommandSet | undefined,
    now: Date
  ): MarketingProductStatus {
    if (!commands) return 'needs-setup';
    const approval = record?.approved;
    if (!record || !approval) return 'commands-unapproved';
    if (commandSetHash(commands) !== approval.hash || commandSetHash(approval.commands) !== approval.hash) {
      return 'commands-changed';
    }
    const active = this.activeRunState();
    if (active?.productId === product.id) return active.status;
    if (!record.enabled) return 'paused';
    const backoff = record.ledger.backoffUntil ? Date.parse(record.ledger.backoffUntil) : NaN;
    if (backoff > now.getTime()) return 'backing-off';
    return 'ready';
  }

  /**
   * The first scheduled tick at which the interval, backoff and daily caps let this product run (at
   * the daily cap, the first tick of the next local day); null when nothing is scheduled.
   */
  private nextRunAt(ledger: ProductLedger, now: Date, maxDraftsPerDay: number): string | null {
    if (!this.started || !this.nextTickAt) return null;
    const nextLocalDay = new Date(now);
    nextLocalDay.setHours(24, 0, 0, 0);
    const earliest = Math.max(
      ledger.lastAutomaticRunAt ? Date.parse(ledger.lastAutomaticRunAt) + RUN_INTERVAL_MS : 0,
      ledger.backoffUntil ? Date.parse(ledger.backoffUntil) : 0,
      draftsToday(ledger, now) >= maxDraftsPerDay ? nextLocalDay.getTime() : 0,
      now.getTime()
    );
    const tick = this.nextTickAt.getTime();
    const ticksToWait = earliest > tick ? Math.ceil((earliest - tick) / RUN_INTERVAL_MS) : 0;
    return new Date(tick + ticksToWait * RUN_INTERVAL_MS).toISOString();
  }

  /** Drafts waiting for review per product name, from the server's needs_review list; empty when it cannot answer. */
  private async waitingCounts(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const connection = this.deps.connection();
    if (!connection) return counts;
    try {
      const rows = await connection.productions.list({ limit: WAITING_PAGE_SIZE, skip: 0, review: 'needs_review' });
      for (const row of rows) {
        const product = row.source?.product;
        if (product) counts.set(product, (counts.get(product) ?? 0) + 1);
      }
    } catch (error) {
      this.deps.logger.warn(`MARKETING: could not count drafts waiting for review: ${messageOf(error)}`);
    }
    return counts;
  }

  private async stateAndPush(): Promise<MarketingState> {
    const state = await this.rescan();
    this.deps.onState(state);
    return state;
  }

  /**
   * Publishes the state. The scan behind a full state (product discovery, the server's waiting-draft
   * count) can take seconds, and a Make posts click must show "Starting" at once, so what the runner
   * holds in memory is pushed first from the last scan; the rescan follows unless a newer push
   * superseded it, so a slow scan never overwrites a newer state.
   */
  private pushState({ pushCached = true } = {}): void {
    const sequence = ++this.pushSequence;
    if (pushCached && this.lastScan) this.deps.onState(this.assemble());
    void this.rescan()
      .then(state => {
        if (sequence === this.pushSequence) this.deps.onState(state);
      })
      .catch(error => this.deps.logger.warn(`MARKETING: could not publish the state: ${messageOf(error)}`));
  }
}
