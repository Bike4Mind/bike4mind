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
/** How long to wait for the stream's first line, which it prints once it is reading. */
const READY_TIMEOUT_MS = 1_500;
/** After a failed run, reports still in flight; they normally arrive before the exit does. */
const SETTLE_MS = 25;
/** The stream stops this long after the last run it served. */
const IDLE_STOP_MS = 60_000;
/** Per run; a command looping over denied writes would otherwise grow this without bound. */
const MAX_DENIALS = 50;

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

const REPORT = /^Sandbox: .+?\(\d+\) deny\(\d+\) (\S+)(?: (.*))?$/;

/** The denial and tag in one kernel report: `Sandbox: mkdir(42) deny(1) file-write-create /x` then the tag on its own line. */
export function parseDenialReport(message: string): { tag: string; denial: SandboxDenial } | null {
  const lines = message.split('\n').map(line => line.trim());
  const match = REPORT.exec(lines[0] ?? '');
  const tag = lines.find(line => line.startsWith(DENIAL_TAG_PREFIX));
  if (!match || !tag) return null;
  return { tag, denial: { operation: match[1] as string, target: match[2] ?? '' } };
}

export type DenialWatch = {
  /** The run's denials, or null when the stream stopped during it and they are unknown. Ends the watch. */
  finish(options: { settle: boolean }): Promise<SandboxDenial[] | null>;
  /** Ends the watch without reading it, for a run handed to the background. */
  release(): void;
};

type Run = { denials: SandboxDenial[]; lost: boolean };

class DenialStream {
  private child: ChildProcess | null = null;
  private ready: Promise<boolean> | null = null;
  private readonly runs = new Map<string, Run>();
  private idleTimer: NodeJS.Timeout | null = null;
  private pending = '';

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
      finish: async ({ settle }) => {
        if (settle) await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
        this.end(tag);
        return run.lost ? null : run.denials;
      },
      release: () => this.end(tag),
    };
  }

  private end(tag: string): void {
    if (!this.runs.delete(tag) || this.runs.size > 0 || !this.child) return;
    this.idleTimer = setTimeout(() => this.stop(), IDLE_STOP_MS);
    this.idleTimer.unref();
  }

  private start(): Promise<boolean> {
    if (this.ready) return this.ready;
    this.ready = new Promise(resolve => {
      const child = spawn(
        LOG,
        ['stream', '--style', 'ndjson', '--predicate', `eventMessage CONTAINS "${DENIAL_TAG_PREFIX}"`],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      this.child = child;
      this.pending = '';
      const timer = setTimeout(() => {
        resolve(false);
        this.stop();
      }, READY_TIMEOUT_MS);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        clearTimeout(timer);
        resolve(true);
        this.read(chunk);
      });
      const gone = () => {
        clearTimeout(timer);
        resolve(false);
        if (this.child !== child) return;
        for (const run of this.runs.values()) run.lost = true;
        this.child = null;
        this.ready = null;
      };
      child.on('error', gone);
      child.on('exit', gone);
      child.unref();
    });
    return this.ready;
  }

  private stop(): void {
    const child = this.child;
    this.child = null;
    this.ready = null;
    for (const run of this.runs.values()) run.lost = true;
    child?.kill();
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
    const run = report && this.runs.get(report.tag);
    if (!report || !run || run.denials.length >= MAX_DENIALS) return;
    const { operation, target } = report.denial;
    if (!run.denials.some(seen => seen.operation === operation && seen.target === target)) {
      run.denials.push(report.denial);
    }
  }
}

const stream = new DenialStream();

/** Collects the denials of the sandboxed run tagged `tag`. Start it before the run starts. */
export function watchDenials(tag: string): Promise<DenialWatch | null> {
  return stream.watch(tag);
}
