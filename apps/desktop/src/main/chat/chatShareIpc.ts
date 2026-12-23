import { isAxiosError, type AxiosInstance } from 'axios';
import type { IpcMain } from 'electron';
import { z } from 'zod';
import { OrganizationSharingPolicySchema } from '@bike4mind/common';
import type { ChatSession } from '@shared/chat';
import {
  chatShareInviteRequestSchema,
  chatShareKind,
  type ChatShareFailure,
  type ChatShareInfo,
  type ChatShareInviteResult,
  type ChatShareLinkResult,
  type ChatShareTurnOffResult,
} from '@shared/chatShare';
import { IPC_CHANNELS } from '@shared/ipc';

export type ChatShareHttp = Pick<AxiosInstance, 'get' | 'post' | 'delete'>;

export interface ChatShareIpcDeps {
  /** The signed-in client's axios instance, or null when signed out. The token never leaves main. */
  getHttp: () => ChatShareHttp | null;
  getUserId: () => string | undefined;
  getSession: (sessionId: string) => Promise<ChatSession | null>;
  /** Opens `{web}/notebooks/{id}` in the default browser; see handoff/index.ts. */
  openNotebookOnWeb: (notebookId: string) => Promise<void>;
  logger: { warn: (line: string) => void };
}

/** Web's link permissions (ShareModal.tsx): a link holder can read the chat and pass it on. */
const LINK_PERMISSIONS = ['read', 'share'] as const;

/** Server ids are ObjectId hex in practice; anything outside this never reaches a URL. */
const NOTEBOOK_ID = /^[A-Za-z0-9_-]{1,64}$/;

const SIGNED_OUT: ChatShareFailure = { ok: false, error: 'Sign in to Bike4Mind to share this chat.', network: false };
const NOT_SHAREABLE: ChatShareFailure = {
  ok: false,
  error: 'This chat is not on Bike4Mind, so it cannot be shared.',
  network: false,
};

const createdInviteSchema = z.object({
  link: z.string().min(1),
  recipients: z.object({ pending: z.array(z.string()) }).optional(),
});
const policyResponseSchema = z.object({ policy: OrganizationSharingPolicySchema.nullable() });
const sessionOwnerSchema = z.object({ userId: z.string() });

/**
 * The notebook behind a Desktop chat: a web chat's, or the web original of a copy kept on this
 * computer. Read from the stored session, so a chat on this computer never reaches the sharing API
 * whatever the renderer sends.
 */
export async function notebookIdForShare(
  getSession: ChatShareIpcDeps['getSession'],
  sessionId: unknown
): Promise<string | null> {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const session = await getSession(sessionId);
  const origin = session?.importOrigin;
  if (!origin || chatShareKind(origin) === 'local') return null;
  return NOTEBOOK_ID.test(origin.sourceId) ? origin.sourceId : null;
}

/** The server's own words when it gave any, since they name what was wrong (a recipient, a policy). */
function serverMessage(error: unknown): string | undefined {
  if (!isAxiosError(error)) return undefined;
  const body: unknown = error.response?.data;
  if (typeof body !== 'object' || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const text = record.error ?? record.message;
  return typeof text === 'string' && text.trim() ? text : undefined;
}

export function describeShareFailure(error: unknown): ChatShareFailure {
  if (isAxiosError(error) && !error.response) {
    return { ok: false, error: 'Bike4Mind could not be reached.', network: true };
  }
  const message = serverMessage(error);
  if (message) return { ok: false, error: message, network: false };
  const status = isAxiosError(error) ? error.response?.status : undefined;
  if (status === 401) return { ok: false, error: 'Your session has expired. Sign in again.', network: false };
  return {
    ok: false,
    error: status ? `The server answered ${status}.` : error instanceof Error ? error.message : 'Unknown error.',
    network: false,
  };
}

const notebookPath = (notebookId: string) => `/api/v1/sessions/${encodeURIComponent(notebookId)}/invites`;

export function registerChatShareIpc(ipc: Pick<IpcMain, 'handle'>, deps: ChatShareIpcDeps): void {
  /** Resolves the notebook and client, or the failure that stops the call before any request. */
  const target = async (
    sessionId: unknown
  ): Promise<
    { ready: true; notebookId: string; http: ChatShareHttp } | { ready: false; failure: ChatShareFailure }
  > => {
    const notebookId = await notebookIdForShare(deps.getSession, sessionId);
    if (!notebookId) return { ready: false, failure: NOT_SHAREABLE };
    const http = deps.getHttp();
    if (!http) return { ready: false, failure: SIGNED_OUT };
    return { ready: true, notebookId, http };
  };

  ipc.handle(IPC_CHANNELS.chatShareGetInfo, async (_event, sessionId: unknown): Promise<ChatShareInfo> => {
    const resolved = await target(sessionId);
    if (!resolved.ready) return resolved.failure;
    const { notebookId, http } = resolved;
    const id = encodeURIComponent(notebookId);
    // Both are hints: the server enforces ownership and policy on every write, so a failed read
    // only hides "Turn off links" or the policy note, as on web.
    const [policy, owner] = await Promise.all([
      http
        .get(`/api/sessions/${id}/sharingPolicy`)
        .then(response => policyResponseSchema.parse(response.data).policy)
        .catch((error: unknown) => {
          deps.logger.warn(`SHARE: could not read the sharing policy: ${describeShareFailure(error).error}`);
          return null;
        }),
      http
        .get(`/api/sessions/${id}`)
        .then(response => sessionOwnerSchema.parse(response.data).userId)
        .catch((error: unknown) => {
          deps.logger.warn(`SHARE: could not read the chat's owner: ${describeShareFailure(error).error}`);
          return null;
        }),
    ]);
    const userId = deps.getUserId();
    return { ok: true, isOwner: !!owner && owner === userId, policy };
  });

  ipc.handle(IPC_CHANNELS.chatShareCreateLink, async (_event, sessionId: unknown): Promise<ChatShareLinkResult> => {
    const resolved = await target(sessionId);
    if (!resolved.ready) return resolved.failure;
    try {
      const response = await resolved.http.post(notebookPath(resolved.notebookId), {
        permissions: [...LINK_PERMISSIONS],
      });
      return { ok: true, link: createdInviteSchema.parse(response.data).link };
    } catch (error: unknown) {
      return describeShareFailure(error);
    }
  });

  ipc.handle(IPC_CHANNELS.chatShareInvite, async (_event, raw: unknown): Promise<ChatShareInviteResult> => {
    const request = chatShareInviteRequestSchema.safeParse(raw);
    if (!request.success) return { ok: false, error: 'Enter an email or a username.', network: false };
    const resolved = await target(request.data.sessionId);
    if (!resolved.ready) return resolved.failure;
    try {
      const response = await resolved.http.post(notebookPath(resolved.notebookId), {
        permissions: [...LINK_PERMISSIONS],
        recipients: request.data.recipients,
      });
      const created = createdInviteSchema.parse(response.data);
      return { ok: true, invited: created.recipients?.pending.length ?? request.data.recipients.length };
    } catch (error: unknown) {
      return describeShareFailure(error);
    }
  });

  ipc.handle(
    IPC_CHANNELS.chatShareTurnOffLinks,
    async (_event, sessionId: unknown): Promise<ChatShareTurnOffResult> => {
      const resolved = await target(sessionId);
      if (!resolved.ready) return resolved.failure;
      try {
        // Web's own route (useCancelInvite): the raw InviteType keeps it on the [type] catch-all,
        // and a body naming nobody cancels every link and unaccepted invite.
        await resolved.http.delete(`/api/Session/${encodeURIComponent(resolved.notebookId)}/invites`, { data: {} });
        return { ok: true, outcome: 'off' };
      } catch (error: unknown) {
        if (isAxiosError(error) && error.response?.status === 404) return { ok: true, outcome: 'none' };
        return describeShareFailure(error);
      }
    }
  );

  ipc.handle(IPC_CHANNELS.chatShareOpenOnWeb, async (_event, sessionId: unknown): Promise<void> => {
    const notebookId = await notebookIdForShare(deps.getSession, sessionId);
    if (notebookId) await deps.openNotebookOnWeb(notebookId);
  });
}
