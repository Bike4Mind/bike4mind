import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/**
 * What the macOS sandbox denied during one sandboxed run.
 *
 * Every deny rule of the run's profile carries `(with message "<tag>")`, and the kernel appends that tag to
 * each denial it reports. One shared `log stream` reads those reports live while any sandboxed run is in
 * flight, and each run collects the ones bearing its own tag. A live stream is used because `log show` both
 * costs 0.7-2 s a call and leaves most kernel sandbox reports out.
 */

export type SandboxDenial = { operation: string; target: string };

export const DENIAL_TAG_PREFIX = 'b4m-sandbox-run-';

const LOG = '/usr/bin/log';
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
/** The marker probe asks to exec this and is denied, so nothing runs; only the tagged report is wanted. */
const PROBE_TARGET = '/usr/bin/false';
/** How long to wait for the stream's first line, which it prints once it is reading. */
const READY_TIMEOUT_MS = 1_500;
/** After the stream fails to start, runs go without it for this long rather than each waiting on a new try. */
const RETRY_AFTER_MS = 60_000;
/** The stream stops this long after the last run it served. */
const IDLE_STOP_MS = 60_000;
/** Per run; a command looping over denied writes would otherwise grow this without bound. */
const MAX_DENIALS = 50;
/** The longest a failed run waits for its marker. Reports later than that reach `onLate` instead. */
export const MARKER_CAP_MS = 2_000;
/** A finished run's tag is still listened for this long, for reports the system delivers late. */
const LATE_WINDOW_MS = 30_000;
/**
 * The stream prints its first line before it delivers reports, so a run started at once could lose its own. A
 * marker is resent this often, up to READY_ATTEMPTS times, until it is read back. Every send uses the same tag, so a
 * slow answer to an early send still counts.
 */
const READY_RETRY_MS = 100;
const READY_ATTEMPTS = 15;
/** Markers stop being used for RETRY_AFTER_MS after this many in a row never arrive. */
const MARKER_FAILURES_TO_DISTRUST = 3;

export function newDenialTag(): string {
  return `${DENIAL_TAG_PREFIX}${randomUUID()}`;
}

/** `profile` with `(with message "<tag>")` added to each `(deny ...)` rule, one rule per line as sandbox.ts writes them. */
export function tagDenyRules(profile: string, tag: string): string {
  return profile
    .split('\n')
    .map(line => (/^\(deny .*\)$/.test(line) ? `${line.slice(0, -1)} (with message "${tag}"))` : line))
    .join('\n');
}

// The kernel may prefix a repeated report with "N duplicate report for ".
const REPORT = /(?:^|for )Sandbox: .+?\(\d+\) deny\(\d+\) (\S+)(?: (.*))?$/;

/** The denial and tag in one kernel report: `Sandbox: mkdir(42) deny(1) file-write-create /x` then the tag on its own line. */
export function parseDenialReport(message: string): { tag: string; denial: SandboxDenial } | null {
  const lines = message.split('\n').map(line => line.trim());
  const match = REPORT.exec(lines[0] ?? '');
  const tag = lines.find(line => line.startsWith(DENIAL_TAG_PREFIX));
  if (!match || !tag) return null;
  return { tag, denial: { operation: match[1] as string, target: match[2] ?? '' } };
}

/**
 * The profile of the marker probe. Started after a run exits, its denial travels the same kernel reporting
 * path as the run's own, and arrives after them (measured in the PR that added it), so its arrival means
 * the run's reports are in.
 */
export function markerProfile(tag: string): string {
  return `(version 1)\n(allow default)\n(deny process-exec (literal "${PROBE_TARGET}") (with message "${tag}"))`;
}

export type FinishOptions = {
  /** How long to wait for reports still in flight when no marker is used, or the marker cannot be sent. */
  waitMs: number;
  /** Ends that wait at the first report. */
  untilDenial?: boolean;
  /** Waits instead until a marker sent now arrives, at most MARKER_CAP_MS. */
  untilMarker?: boolean;
  /** Called with each new report for this run that arrives after `finish` returned, for LATE_WINDOW_MS. */
  onLate?: (denial: SandboxDenial) => void;
};

export type DenialWatch = {
  /** The run's denials, or null when the stream stopped during it and they are unknown. Ends the watch. */
  finish(options: FinishOptions): Promise<SandboxDenial[] | null>;
  /** Ends the watch without reading it, for a run handed to the background. */
  release(): void;
};

type Run = { denials: SandboxDenial[]; lost: boolean; wake?: () => void; onLate?: (denial: SandboxDenial) => void };

type MarkerResult = 'arrived' | 'timed-out' | 'unsent' | 'lost';

export type SpawnLog = (args: readonly string[]) => ChildProcess;
export type SpawnProbe = (profile: string) => ChildProcess;

const spawnLog: SpawnLog = args => spawn(LOG, [...args], { stdio: ['ignore', 'pipe', 'ignore'] });
const spawnProbe: SpawnProbe = profile => spawn(SANDBOX_EXEC, ['-p', profile, PROBE_TARGET], { stdio: 'ignore' });

/** Exported for tests; the app uses the one instance behind `watchDenials`. */
export class DenialStream {
  private child: ChildProcess | null = null;
  private ready: Promise<boolean> | null = null;
  private failedAt = Number.NEGATIVE_INFINITY;
  private readonly runs = new Map<string, Run>();
  /** Finished runs still listening for late reports. */
  private readonly late = new Map<string, Run>();
  private readonly markers = new Map<string, (result: MarkerResult) => void>();
  /** When markers keep not arriving, runs go back to the fixed wait for a while rather than each waiting out the cap. */
  private markerFailedAt = Number.NEGATIVE_INFINITY;
  private markerFailures = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private pending = '';

  constructor(
    private readonly spawnStream: SpawnLog = spawnLog,
    private readonly now: () => number = Date.now,
    private readonly spawnMarker: SpawnProbe = spawnProbe
  ) {}

  /** Starts collecting `tag`'s denials, or null when the stream cannot run; the caller then knows nothing of them. */
  async watch(tag: string): Promise<DenialWatch | null> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const run: Run = { denials: [], lost: false };
    this.runs.set(tag, run);
    if (!(await this.start())) {
      this.end(tag);
      return null;
    }
    return {
      finish: async options => {
        const marker = options.untilMarker && !run.lost && this.markersTrusted() ? await this.sendMarker() : 'unsent';
        this.countMarker(marker);
        if (marker === 'unsent') await this.settle(run, options);
        run.wake = undefined;
        this.end(tag);
        if (options.onLate && !run.lost) this.listenLate(tag, run, options.onLate);
        return run.lost ? null : [...run.denials];
      },
      release: () => this.end(tag),
    };
  }

  private markersTrusted(): boolean {
    return this.now() - this.markerFailedAt >= RETRY_AFTER_MS;
  }

  private countMarker(result: MarkerResult): void {
    if (result === 'arrived') this.markerFailures = 0;
    if (result !== 'timed-out' || ++this.markerFailures < MARKER_FAILURES_TO_DISTRUST) return;
    this.markerFailures = 0;
    this.markerFailedAt = this.now();
  }

  /** Waits until the stream reads back a marker, so it delivers reports; gives up quietly, as before markers. */
  private async confirmReady(child: ChildProcess): Promise<void> {
    if (this.child === child) await this.sendMarker(READY_RETRY_MS * READY_ATTEMPTS, 'ready', READY_RETRY_MS);
  }

  private settle(run: Run, { waitMs, untilDenial = false }: FinishOptions): Promise<void> {
    if (waitMs <= 0 || (untilDenial && run.denials.length > 0)) return Promise.resolve();
    return new Promise<void>(resolve => {
      const timer = setTimeout(resolve, waitMs);
      if (untilDenial) {
        run.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      }
    });
  }

  /** Sends a marker through the kernel's sandbox reports and waits for the stream to read it back. */
  private sendMarker(
    capMs: number = MARKER_CAP_MS,
    kind: 'marker' | 'ready' = 'marker',
    resendMs?: number
  ): Promise<MarkerResult> {
    const tag = `${DENIAL_TAG_PREFIX}${kind}-${randomUUID()}`;
    return new Promise(resolve => {
      let resend: NodeJS.Timeout | undefined;
      const done = (result: MarkerResult) => {
        if (!this.markers.delete(tag)) return;
        clearTimeout(timer);
        clearInterval(resend);
        resolve(result);
      };
      const timer = setTimeout(() => done('timed-out'), capMs);
      this.markers.set(tag, done);
      const send = () => {
        try {
          const probe = this.spawnMarker(markerProfile(tag));
          probe.on('error', () => done('unsent'));
          probe.unref();
        } catch {
          done('unsent');
        }
      };
      send();
      if (resendMs && this.markers.has(tag)) resend = setInterval(send, resendMs);
    });
  }

  private listenLate(tag: string, run: Run, onLate: (denial: SandboxDenial) => void): void {
    run.onLate = onLate;
    this.late.set(tag, run);
    setTimeout(() => this.late.delete(tag), LATE_WINDOW_MS).unref();
  }

  /** Stops the stream now, for app quit. */
  stop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.loseAll();
    child?.kill();
  }

  private end(tag: string): void {
    if (!this.runs.delete(tag) || this.runs.size > 0 || !this.child) return;
    this.idleTimer = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.idleTimer.unref();
  }

  private start(): Promise<boolean> {
    if (this.ready) return this.ready;
    if (this.now() - this.failedAt < RETRY_AFTER_MS) return Promise.resolve(false);
    let child: ChildProcess;
    try {
      child = this.spawnStream([
        'stream',
        '--style',
        'ndjson',
        '--predicate',
        `eventMessage CONTAINS "${DENIAL_TAG_PREFIX}"`,
      ]);
    } catch {
      this.failedAt = this.now();
      return Promise.resolve(false);
    }
    this.ready = new Promise(resolve => {
      const failed = () => {
        this.failedAt = this.now();
        resolve(false);
      };
      this.child = child;
      this.pending = '';
      let started = false;
      const timer = setTimeout(() => {
        failed();
        this.stop();
      }, READY_TIMEOUT_MS);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (!started) {
          clearTimeout(timer);
          started = true;
          void this.confirmReady(child).then(() => resolve(true));
        }
        this.read(chunk);
      });
      const gone = () => {
        clearTimeout(timer);
        if (!started) failed();
        if (this.child !== child) return;
        this.loseAll();
        this.child = null;
        this.ready = null;
      };
      child.on('error', gone);
      child.on('exit', gone);
      // Neither the stream nor its pipe keeps the app running; quitting stops it (see stopDenialStream).
      child.unref();
      (child.stdout as { unref?: () => void } | null)?.unref?.();
    });
    return this.ready;
  }

  /** Everything waiting on the stream learns it is gone, rather than waiting out its timers. */
  private loseAll(): void {
    for (const run of this.runs.values()) run.lost = true;
    this.late.clear();
    for (const marker of [...this.markers.values()]) marker('lost');
  }

  private read(chunk: string): void {
    this.pending += chunk;
    let newline: number;
    while ((newline = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      if (line.startsWith('{')) this.record(line);
    }
  }

  private record(line: string): void {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return; // the stream's own banner and partial lines are not reports
    }
    const message = (event as { eventMessage?: unknown } | null)?.eventMessage;
    if (typeof message !== 'string') return;
    const report = parseDenialReport(message);
    if (!report) return;
    const marker = this.markers.get(report.tag);
    if (marker) return marker('arrived');
    const run = this.runs.get(report.tag) ?? this.late.get(report.tag);
    if (!run || run.denials.length >= MAX_DENIALS) return;
    const { operation, target } = report.denial;
    if (run.denials.some(seen => seen.operation === operation && seen.target === target)) return;
    run.denials.push(report.denial);
    if (run.onLate) run.onLate(report.denial);
    else run.wake?.();
  }
}

const stream = new DenialStream();

/** Collects the denials of the sandboxed run tagged `tag`. Start it before the run starts. */
export function watchDenials(tag: string): Promise<DenialWatch | null> {
  return stream.watch(tag);
}

/** Stops the shared stream; a child process is not ended by its parent's exit. */
export function stopDenialStream(): void {
  stream.stop();
}

process.once('exit', stopDenialStream);
