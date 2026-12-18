import type { AppId } from '@bike4mind/common';
import { appPartition, type AppSlot } from './appSlot';

/** What the runtime needs from an app's session once it exists. */
export type AppSessionPort = {
  /** Clear storage, cache and everything else the session holds. */
  clearData(): Promise<void>;
};

export type AppSessionFactoryDeps<S extends AppSessionPort> = {
  fromPartition(partition: string): S;
  /**
   * Install the whole policy on a new session: its own `b4m-app` handler for `appId`, the
   * permission, device, download and network rules (applyAppSessionPolicy in production).
   */
  configure(session: S, appId: AppId): Promise<void>;
};

/**
 * The one place an app's session is created. Electron's global `protocol.handle` serves only the
 * default session, so each app session gets its own `b4m-app` handler, and it and the rest of the
 * policy are installed here, before the session is handed to anything that could load in it.
 */
export class AppSessionFactory<S extends AppSessionPort> {
  private readonly sessions = new Map<string, Promise<S>>();

  constructor(private readonly deps: AppSessionFactoryDeps<S>) {}

  /** The slot's session, resolved only once its whole policy is in effect. */
  sessionFor(slot: AppSlot): Promise<S> {
    const existing = this.sessions.get(slot.key);
    if (existing) return existing;
    const session = this.deps.fromPartition(appPartition(slot));
    const configured = this.deps.configure(session, slot.appId).then(() => session);
    // A failed configuration is not cached: the next use tries again rather than inheriting it.
    configured.catch(() => this.sessions.delete(slot.key));
    this.sessions.set(slot.key, configured);
    return configured;
  }

  /** Wipe the slot's stored data. Creates (and so configures) the session if this run had none. */
  async clearData(slot: AppSlot): Promise<void> {
    await (await this.sessionFor(slot)).clearData();
  }
}
