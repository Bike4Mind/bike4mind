import { ADMIN_ASSISTANT_SURFACE } from './adminAssistant';
import { ForbiddenError } from './errors';

/**
 * How long a session's content is kept and where it may travel.
 *
 * - `standard` (or absent, for every session older than this field): an ordinary notebook.
 * - `temporary`: works normally while open, but never appears in a notebook list or search, is
 *   never shared, published, exported, copied into another notebook or fed to memory or indexing,
 *   and is deleted TEMPORARY_SESSION_RETENTION_DAYS after creation by the temporary-session cleanup
 *   job (apps/workers/src/cron/temporarySessionCleanup.ts).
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

export const TEMPORARY_SESSION_RETENTION_DAYS = 30;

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
