import type { IpcMain } from 'electron';
import type { ChatSessionSummary } from '@shared/chat';
import { IPC_CHANNELS, type CreateSessionRequest, type CreatedSession } from '@shared/ipc';
import { newWebChatRequestSchema, type NewWebChatRequest } from '@shared/webLinkedChat';
import type { PlacementOutcome } from './sidebarIpc';

/** What the create handlers need from main; kept apart from the IPC so they can be tested alone. */
export interface SessionCreation {
  createSession: (mode: PlainSessionMode, options?: { temporary: true }) => Promise<ChatSessionSummary>;
  /**
   * A chat synced with a new web notebook, or null when this send cannot start one (web sync off,
   * signed out, a skill or attachment, a model the server does not offer, the server unreachable).
   * Never throws: a null starts a local chat instead.
   */
  createWebSession?: (request: NewWebChatRequest) => Promise<ChatSessionSummary | null>;
  /** Files a freshly minted session; see placeNewSession. */
  place: (sessionId: string, sectionId: unknown) => Promise<PlacementOutcome>;
}

export type PlainSessionMode = NonNullable<CreateSessionRequest['mode']>;

/** The renderer's request is untrusted: anything but an explicit 'studio' starts a Chat session. */
export function plainSessionMode(value: unknown): PlainSessionMode {
  return value === 'studio' ? 'studio' : 'chat';
}

const placement = (outcome: PlacementOutcome): Pick<CreatedSession, 'sidebarSections' | 'placementFailed'> => ({
  sidebarSections: outcome.sections,
  placementFailed: outcome.failed || undefined,
});

async function webSession(
  creation: SessionCreation,
  mode: PlainSessionMode,
  web: unknown
): Promise<ChatSessionSummary | null> {
  if (mode !== 'chat' || web === undefined || !creation.createWebSession) return null;
  const request = newWebChatRequestSchema.safeParse(web);
  return request.success ? creation.createWebSession(request.data) : null;
}

export function registerSessionCreateIpc(ipc: Pick<IpcMain, 'handle'>, creation: SessionCreation): void {
  ipc.handle(
    IPC_CHANNELS.chatCreateSession,
    async (_event, request: CreateSessionRequest | undefined): Promise<CreatedSession> => {
      const mode = plainSessionMode(request?.mode);
      // A temporary chat never starts a web chat, whatever the draft's model could have done.
      const temporary = mode === 'chat' && request?.temporary === true;
      const session = temporary
        ? await creation.createSession(mode, { temporary: true })
        : ((await webSession(creation, mode, request?.web)) ?? (await creation.createSession(mode)));
      return { session, ...placement(await creation.place(session.id, request?.sectionId)) };
    }
  );
}
