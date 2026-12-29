import type { StudioDiagnosticSink } from './StudioDiagnostics';

export class StudioJobScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private scope: string | null = null;
  private readonly due = new Map<string, { at: number; delay: number }>();
  constructor(
    private readonly deps: {
      diagnostic?: StudioDiagnosticSink;
      scope(): string | null;
      /** Runs every tick, so it must pace itself. */
      cleanup(): Promise<void>;
      /** Ids of the workspaces with a job that may still change. */
      unsettled(): Promise<readonly string[]>;
      sessions(): Promise<readonly { id: string; studioWorkspaceId?: string }[]>;
      workspace(sessionId: string, scope: string): Promise<{ workspaceId: string } | null>;
      recover(sessionId: string): Promise<unknown>;
      changed(sessionId: string, workspaceId: string): void;
    }
  ) {}

  start(): void {
    if (!this.timer && !this.stopped) this.schedule(0);
  }
  dispose(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.due.clear();
  }
  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      void this.tick();
    }, delay);
    this.timer.unref();
  }
  private postpone(workspaceId: string, initial: number, limit: number): void {
    const delay = Math.min((this.due.get(workspaceId)?.delay ?? initial) * 2, limit);
    this.due.set(workspaceId, { at: Date.now() + delay, delay });
  }
  async tick(): Promise<void> {
    if (this.stopped) return;
    const scope = this.deps.scope();
    if (scope !== this.scope) {
      this.scope = scope;
      this.due.clear();
    }
    try {
      if (!scope) return;
      await this.deps.cleanup();
      const unsettled = new Set(await this.deps.unsettled());
      if (this.stopped || scope !== this.deps.scope()) return;
      for (const id of this.due.keys()) if (!unsettled.has(id)) this.due.delete(id);
      const wanted = new Set([...unsettled].filter(id => (this.due.get(id)?.at ?? 0) <= Date.now()));
      // Finding a workspace's chat means resolving every chat until it turns up, so only do it for due work.
      if (!wanted.size) return;
      for (const session of await this.deps.sessions()) {
        if (!wanted.size) break;
        if (this.stopped || scope !== this.deps.scope()) return;
        let workspaceId: string | undefined;
        let phase: 'scheduler-workspace' | 'scheduler-recovery' = 'scheduler-workspace';
        try {
          const workspace = session.studioWorkspaceId
            ? { workspaceId: session.studioWorkspaceId }
            : await this.deps.workspace(session.id, scope);
          if (this.stopped || scope !== this.deps.scope()) return;
          if (!workspace || !wanted.delete(workspace.workspaceId)) continue;
          workspaceId = workspace.workspaceId;
          phase = 'scheduler-recovery';
          await this.deps.recover(session.id);
          if (this.stopped || scope !== this.deps.scope()) return;
          this.deps.changed(session.id, workspaceId);
          this.postpone(workspaceId, 2500, 60_000);
        } catch {
          if (this.stopped || scope !== this.deps.scope()) return;
          this.deps.diagnostic?.(phase, { sessionId: session.id, ...(workspaceId ? { workspaceId } : {}) });
          if (workspaceId) this.postpone(workspaceId, 5000, 300_000);
        }
      }
      // No remaining chat owns these; cleanup removes them later.
      for (const id of wanted) this.postpone(id, 5000, 300_000);
    } catch {
      if (!this.stopped && scope === this.deps.scope()) this.deps.diagnostic?.('scheduler-enumeration', {});
    } finally {
      if (!this.stopped) this.schedule(5000);
    }
  }
}
