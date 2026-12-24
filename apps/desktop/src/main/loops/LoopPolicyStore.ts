import type { LoopPolicy, LoopRunnerSettings } from '@shared/loopRunner';
import type { PrivateFile } from '../privateFile';

/** A worktree a runner session cut, so cleanup only ever touches its own. */
export interface RunnerWorktree {
  sessionId: string;
  /** The checkout the worktree was cut from. */
  directory: string;
  path: string;
  branch: string;
  ticketId: string;
  createdAt: string;
  finishedAt?: string;
}

interface Stored {
  /** environment key -> loopId -> policy */
  policies: Record<string, Record<string, LoopPolicy>>;
  /** environment key -> loopId -> stage -> fingerprint of what the stage runs, taken at its first claim after approval. */
  approved: Record<string, Record<string, Record<string, string>>>;
  /** environment key -> loopId -> stage -> fingerprint the user approved by re-approving after a withdrawal. */
  known: Record<string, Record<string, Record<string, string>>>;
  settings: Record<string, LoopRunnerSettings>;
  worktrees: RunnerWorktree[];
}

const DEFAULT_SETTINGS: LoopRunnerSettings = { enabled: false, runOnBattery: false };

/**
 * The runner's persisted state: per-environment settings, the loops the user approved, and the
 * worktrees runner sessions created. Unlike a session's approval mode none of it resets on
 * relaunch; that is what lets a crashed runner resume without asking again.
 */
export class LoopPolicyStore {
  private cache: Stored | undefined;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: PrivateFile) {}

  private async load(): Promise<Stored> {
    if (this.cache) return this.cache;
    let parsed: Partial<Stored> = {};
    try {
      parsed = JSON.parse((await this.file.read()) ?? '{}') as Partial<Stored>;
    } catch {
      // A corrupt file loses approvals, which only means asking again: the safe direction.
    }
    this.cache = {
      policies: parsed.policies ?? {},
      approved: parsed.approved ?? {},
      known: parsed.known ?? {},
      settings: parsed.settings ?? {},
      worktrees: parsed.worktrees ?? [],
    };
    return this.cache;
  }

  private async save(change: (stored: Stored) => void): Promise<void> {
    const stored = await this.load();
    change(stored);
    const text = JSON.stringify(stored, null, 2);
    const write = this.writing.catch(() => undefined).then(() => this.file.write(text));
    this.writing = write;
    await write;
  }

  async settings(env: string): Promise<LoopRunnerSettings> {
    return { ...DEFAULT_SETTINGS, ...(await this.load()).settings[env] };
  }

  async setSettings(env: string, patch: Partial<LoopRunnerSettings>): Promise<LoopRunnerSettings> {
    let next = DEFAULT_SETTINGS;
    await this.save(stored => {
      next = { ...DEFAULT_SETTINGS, ...stored.settings[env], ...patch };
      stored.settings[env] = next;
    });
    return next;
  }

  /** Approved loops only: a policy from before fingerprints, or one whose loop changed, needs approving again. */
  async policies(env: string): Promise<LoopPolicy[]> {
    const stored = await this.load();
    const approved = stored.approved[env] ?? {};
    return Object.values(stored.policies[env] ?? {}).filter(policy => approved[policy.loopId]);
  }

  async policy(env: string, loopId: string): Promise<LoopPolicy | null> {
    const stored = await this.load();
    return stored.approved[env]?.[loopId] ? (stored.policies[env]?.[loopId] ?? null) : null;
  }

  async approve(env: string, policy: LoopPolicy): Promise<void> {
    await this.save(stored => {
      stored.policies[env] = { ...stored.policies[env], [policy.loopId]: policy };
      stored.approved[env] = { ...stored.approved[env], [policy.loopId]: {} };
    });
  }

  /**
   * Whether `fingerprint` is what the loop's `stage` ran under this approval. The first claim after approval records
   * its stage; a later stage records only what the user approved at an earlier withdrawal. Anything else withdraws
   * the approval, so the loop's approval card shows again.
   */
  async matchesApproval(env: string, loopId: string, stage: string, fingerprint: string): Promise<boolean> {
    const stored = await this.load();
    const stages = stored.approved[env]?.[loopId];
    if (!stages) return false;
    if (stages[stage] === fingerprint) return true;
    const record =
      stages[stage] === undefined &&
      (Object.keys(stages).length === 0 || stored.known[env]?.[loopId]?.[stage] === fingerprint);
    await this.save(next => {
      const current = next.approved[env]?.[loopId];
      if (!current) return;
      if (record) {
        current[stage] = fingerprint;
        return;
      }
      // Re-approving approves the loop as it is now, so this claim's stage must not ask a second time.
      next.known[env] = {
        ...next.known[env],
        [loopId]: { ...next.known[env]?.[loopId], ...current, [stage]: fingerprint },
      };
      delete next.approved[env][loopId];
    });
    return record;
  }

  async revoke(env: string, loopId: string): Promise<void> {
    await this.save(stored => {
      delete stored.policies[env]?.[loopId];
      delete stored.approved[env]?.[loopId];
      delete stored.known[env]?.[loopId];
    });
  }

  async worktrees(): Promise<RunnerWorktree[]> {
    return [...(await this.load()).worktrees];
  }

  async recordWorktree(worktree: RunnerWorktree): Promise<void> {
    await this.save(stored => {
      stored.worktrees = [...stored.worktrees.filter(entry => entry.sessionId !== worktree.sessionId), worktree];
    });
  }

  async finishWorktree(sessionId: string, finishedAt: string): Promise<void> {
    await this.save(stored => {
      stored.worktrees = stored.worktrees.map(entry =>
        entry.sessionId === sessionId ? { ...entry, finishedAt } : entry
      );
    });
  }

  async forgetWorktree(sessionId: string): Promise<void> {
    await this.save(stored => {
      stored.worktrees = stored.worktrees.filter(entry => entry.sessionId !== sessionId);
    });
  }
}
