import { z } from 'zod';
import { isLocalModel, OPTIMISTIC_ID_PREFIX, type ChatSession } from './chat';
import { isImportedMessageId, type ChatImportOrigin } from './claudeImport';

/**
 * A Bike4Mind web chat the desktop still mirrors, where a typed message is added to the web
 * session itself (POST /api/v1/turns) rather than run by the local agent loop. See
 * ChatService.sendLinkedTurn.
 */

type LinkedSessionFields = Pick<ChatSession, 'mode' | 'importOrigin' | 'messages' | 'orchestrate' | 'model'>;

/**
 * How long a running mark holds without being renewed. Each sync that still sees the reply
 * unsettled stamps it again (every few minutes while sync is on), so it lapses only when nothing
 * can refresh it: sync turned off, the notebook gone, or a stop the server never confirmed.
 */
export const LINKED_RUNNING_LEASE_MS = 10 * 60_000;

/** A reply in the notebook is still being written, as far as this copy knows. */
export function isLinkedReplyRunning(
  origin: Pick<ChatImportOrigin, 'runningSince'> | undefined,
  now = Date.now()
): boolean {
  const since = origin?.runningSince ? Date.parse(origin.runningSince) : NaN;
  return Number.isFinite(since) && now - since < LINKED_RUNNING_LEASE_MS;
}

/**
 * Still synced with its web notebook: a basic chat without orchestration that nothing has
 * continued locally. A prompt the renderer is still drawing
 * optimistically is not stored yet, so it does not count as a local message.
 */
export function isLinkedWebSession(session: LinkedSessionFields): boolean {
  const origin = session.importOrigin;
  if (origin?.kind !== 'b4m-web' || origin.forkedAt) return false;
  if (session.mode !== 'chat' || session.orchestrate) return false;
  return session.messages.every(
    message => isImportedMessageId(message.id) || message.id.startsWith(OPTIMISTIC_ID_PREFIX)
  );
}

/**
 * A synced chat that has no message yet: one Desktop started as a web notebook whose first send
 * never got through. The sync never writes an empty notebook, so only Desktop makes these.
 */
export function isUnsentWebChat(session: LinkedSessionFields): boolean {
  return isLinkedWebSession(session) && session.messages.length === 0;
}

/**
 * A chat draft's first send, which main may start as a web notebook rather than a local chat; see
 * ClaudeImportService.createWebChat. The prompt is read only for skills, which run locally.
 */
export const newWebChatRequestSchema = z.object({
  model: z.string().min(1),
  prompt: z.string(),
  attachments: z.number().int().nonnegative(),
  /** "New chat in project": the Bike4Mind project the new notebook joins before its first turn. */
  projectId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
});
export type NewWebChatRequest = z.infer<typeof newWebChatRequestSchema>;

/**
 * Whether a chat draft could start synced with the web, as far as its own settings go. Main still
 * decides: web sync, sign-in, skills and the server's model list are its to check.
 */
export function draftCanStartOnWeb(
  draft: Pick<
    ChatSession,
    'mode' | 'orchestrate' | 'grantedDirectories' | 'project' | 'model' | 'generation' | 'temporary'
  >
): boolean {
  if (draft.mode !== 'chat' || draft.orchestrate || draft.project || draft.temporary) return false;
  if (draft.grantedDirectories?.length) return false;
  // A web turn runs on the server's sampling defaults, so overrides set here would be ignored.
  if (draft.generation && Object.keys(draft.generation).length > 0) return false;
  return !!draft.model && !isLocalModel(draft.model);
}

/** What about one send decides whether the server can run it. */
export interface LinkedSendRequest {
  attachments: number;
  /** An edit of an earlier prompt, which rewinds the thread. */
  replaces?: boolean;
  /** A `/skill` invocation or a skill named mid-message: both run locally. */
  skill?: boolean;
  notes?: number;
  /** Anything not typed in this window's composer: a queue release, relay, loop or spawn seed. */
  automated?: boolean;
}

/**
 * What a synced chat cannot do on the server and so needs a local copy for: a send the server
 * turn cannot run, a rewind of its history, or a Desktop-only capability switched on.
 */
export const LOCAL_COPY_REASONS = [
  'attachment',
  'skill',
  'notes',
  'edit',
  'regenerate',
  'local-model',
  'automated',
  'folder',
  'orchestrate',
  'context',
  'offline',
] as const;
export type LocalCopyReason = (typeof LOCAL_COPY_REASONS)[number];

/**
 * Why this send cannot be a turn of the web session, or null when it can. Only meaningful for a
 * session that isLinkedWebSession accepts: anything else is not synced to begin with.
 */
export function linkedSendBlocker(
  session: Pick<LinkedSessionFields, 'model'>,
  request: LinkedSendRequest
): LocalCopyReason | null {
  if (request.automated) return 'automated';
  if (request.replaces) return 'edit';
  if (request.skill) return 'skill';
  if (request.notes) return 'notes';
  if (!session.model || isLocalModel(session.model)) return 'local-model';
  return null;
}

/**
 * Whether this send goes to the web session. Skills, rewinding history and on-device models
 * still need a local copy; see ChatService.continueAsLocalCopy.
 */
export function isLinkedWebSend(session: LinkedSessionFields, request: LinkedSendRequest): boolean {
  return isLinkedWebSession(session) && linkedSendBlocker(session, request) === null;
}

const LOCAL_COPY_WHY: Record<LocalCopyReason, string> = {
  attachment: "These files couldn't be uploaded to the web chat.",
  skill: "Skills run on this computer, so this message can't go to the web chat.",
  notes: "Notes only work on this computer, so this message can't go to the web chat.",
  edit: 'Editing a sent message rewrites the history, which the web chat keeps as it is.',
  regenerate: 'Regenerating a reply rewrites the history, which the web chat keeps as it is.',
  'local-model': "The model you picked runs on this computer, so it can't reply in the web chat.",
  automated: 'Only messages you type here can go to the web chat.',
  folder: "Shared folders only work on this computer, so the web chat can't use them.",
  orchestrate: "Orchestration runs on this computer, so the web chat can't use it.",
  context: 'Clearing or compacting the context rewrites the history, which the web chat keeps as it is.',
  offline: "You're offline, so nothing can go to the web chat until you reconnect.",
};

/** The composer's note while a synced web chat cannot reach the web; Send waits for the connection. */
export const LINKED_OFFLINE_REASON = "You're offline. Reconnect to send to the web chat.";

/** The local copy dialog's explanation: why, the specific cause when known, then what a copy does. */
export function localCopyExplanation(reason: LocalCopyReason, detail?: string): string {
  const why = detail ? `${LOCAL_COPY_WHY[reason]} ${detail}` : LOCAL_COPY_WHY[reason];
  return `${why} A local copy takes the history with it. The web chat stays as it is and keeps syncing.`;
}

/** The title a local copy of a synced chat starts with, so the two rows tell apart in the sidebar. */
export function localCopyTitle(title: string): string {
  return `${title} (local copy)`;
}

/** A linked chat takes no new message while a reply in its notebook is being written, here or on the web. */
export function isLinkedChatBusy(session: LinkedSessionFields, replying: boolean, now = Date.now()): boolean {
  return isLinkedWebSession(session) && (replying || isLinkedReplyRunning(session.importOrigin, now));
}
