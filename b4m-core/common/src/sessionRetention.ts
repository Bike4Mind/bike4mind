import { ADMIN_ASSISTANT_SURFACE } from './adminAssistant';
import { ForbiddenError } from './errors';

/**
 * How long a session's content is kept and where it may travel.
 *
 * - `standard` (or absent, for every session older than this field): an ordinary notebook.
 * - `temporary`: works normally while open, but never appears in a notebook list or search, is
 *   never shared, published, exported, copied into another notebook or fed to memory or indexing.
 *   A user's temporary chat is deleted when it is closed: the web client sends DELETE as the chat is
 *   left (useCloseTemporaryChat), which hides it at once, and the temporary-session cleanup job
 *   (apps/workers/src/cron/temporarySessionCleanup.ts) then erases it. One never closed (a tab that
 *   was killed) is erased after TEMPORARY_SESSION_IDLE_HOURS without activity. The admin
 *   assistant's sessions, and those created from a channel with no chat to close
 *   (CREATION_RETAINED_ORIGIN_CHANNELS), keep the creation rule: erased
 *   TEMPORARY_SESSION_RETENTION_DAYS after creation. isClosableTemporarySession is the split.
 *
 * The list/search exclusion is enforced in the Session model (temporarySessionPlugin in
 * packages/database), so a new listing is safe without knowing the mode exists. Writers that move
 * one specific session's content elsewhere call assertSessionNotTemporary at their entry point.
 * Artifacts made in a temporary session carry `retentionMode: 'temporary'` too and are hidden from
 * artifact lists and search by the same rule (ArtifactModel in packages/database).
 * apps/client/server/sessions/temporarySessionGuards.repo.test.ts checks that each entry point its
 * patterns find names the guard; it does not prove where the guard sits, so the riskiest doors
 * (clone, publish, memory) also have behavioral tests.
 */
export const SESSION_RETENTION_MODES = ['standard', 'temporary'] as const;
export type SessionRetentionMode = (typeof SESSION_RETENTION_MODES)[number];

/** The admin assistant's and those of CREATION_RETAINED_ORIGIN_CHANNELS; a user's temporary chat goes when it is closed. */
export const TEMPORARY_SESSION_RETENTION_DAYS = 30;

/** A user's temporary chat that was never closed is erased after this long without activity. */
export const TEMPORARY_SESSION_IDLE_HOURS = 24;

/**
 * A closed chat is erased only after this long, so work still running for it (a streaming reply, an
 * image job) has landed its messages and files before the sweep collects them.
 */
export const TEMPORARY_SESSION_CLOSE_GRACE_HOURS = 1;

/**
 * Origin channels whose clients never send the close, so their temporary sessions keep the creation
 * rule. Must stay in sync with SessionModel.findExpiredTemporarySessionIds (packages/database).
 */
export const CREATION_RETAINED_ORIGIN_CHANNELS = ['api', 'cli', 'slack', 'agent'] as const;

/** A temporary chat that is deleted when closed: not the admin assistant's, and not from a channel with no close. */
export function isClosableTemporarySession(
  session:
    | { retentionMode?: string | null; surface?: string | null; origin?: { channel?: string | null } | null }
    | null
    | undefined
): boolean {
  if (!isTemporarySession(session) || session?.surface === ADMIN_ASSISTANT_SURFACE) return false;
  const channel = session?.origin?.channel;
  return !channel || !(CREATION_RETAINED_ORIGIN_CHANNELS as readonly string[]).includes(channel);
}

/**
 * A surface that reuses its latest temporary session (the admin assistant panel) stops reusing it
 * after this many days, so the conversation it hands out is never one the cleanup is about to delete.
 */
export const TEMPORARY_SESSION_REUSE_DAYS = TEMPORARY_SESSION_RETENTION_DAYS - 1;

/** The query option that lets a read see temporary sessions; see temporarySessionPlugin. */
export const INCLUDE_TEMPORARY_SESSIONS_OPTION = 'includeTemporary' as const;

export function isTemporarySession(session: { retentionMode?: string | null } | null | undefined): boolean {
  return session?.retentionMode === 'temporary';
}

/**
 * The retention mode a new session is created with. Decided by the server from the surface: the
 * admin assistant's sessions hold admin lookups (user emails, payment details, abuse evidence), so
 * they are always temporary whatever the caller asked for.
 */
export function resolveSessionRetentionMode(
  surface: string | null | undefined,
  requested?: SessionRetentionMode
): SessionRetentionMode | undefined {
  if (surface === ADMIN_ASSISTANT_SURFACE) return 'temporary';
  return requested === 'temporary' ? 'temporary' : undefined;
}

/** What a guarded entry point was about to do with the session; named in the refusal. */
export type TemporarySessionGuardedAction =
  'share' | 'publish' | 'export' | 'copy' | 'move' | 'attach-to-project' | 'memory' | 'index';

export const TEMPORARY_SESSION_REFUSAL = 'This is a temporary chat, so it cannot be';

const ACTION_PHRASES: Record<TemporarySessionGuardedAction, string> = {
  share: 'shared',
  publish: 'published',
  export: 'exported',
  copy: 'copied into a notebook',
  move: 'moved',
  'attach-to-project': 'added to a project',
  memory: 'used for memory',
  index: 'indexed',
};

export function assertSessionNotTemporary(
  session: { retentionMode?: string | null } | null | undefined,
  action: TemporarySessionGuardedAction
): void {
  if (!isTemporarySession(session)) return;
  throw new ForbiddenError(`${TEMPORARY_SESSION_REFUSAL} ${ACTION_PHRASES[action]}.`, {
    reason: 'temporary_session',
    action,
  });
}
