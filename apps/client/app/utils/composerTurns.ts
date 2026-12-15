import { api } from '@client/app/contexts/ApiContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import type {
  IChatHistoryItemDocument,
  ISessionDocument,
  LLMApiRequestBody,
  SessionTurnComposerOptions,
  SessionTurnRequest,
} from '@bike4mind/common';
import { AxiosError, AxiosHeaders } from 'axios';

/** Opt-in switch for sending composer turns through POST /api/v1/turns instead of /api/ai/llm. */
export const COMPOSER_VIA_TURNS_STORAGE_KEY = 'b4m.composerViaTurns';

export const isComposerViaTurnsEnabled = (): boolean => {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(COMPOSER_VIA_TURNS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
};

const TURNS_PATH = '/api/v1/turns';
const NEW_SESSION_NAME = 'New Notebook';

type ComposerTurnBody = SessionTurnRequest & { composer: SessionTurnComposerOptions };

/** Splits the composer's llm.ts payload into the public turn request plus the `composer` extras. */
export function buildComposerTurnBody(payload: LLMApiRequestBody, sessionId: string): ComposerTurnBody {
  const {
    sessionId: _sessionId,
    agentIds: _agentIds,
    retentionMode: _retentionMode,
    message,
    params,
    organizationId,
    clientSubmittedAt,
    ...composerFields
  } = payload;
  const { model, ...llmParams } = params;

  return {
    session_id: sessionId,
    message,
    model,
    ...(organizationId !== undefined ? { organization_id: organizationId } : {}),
    ...(clientSubmittedAt !== undefined ? { client_submitted_at: clientSubmittedAt } : {}),
    composer: { ...composerFields, params: llmParams } as SessionTurnComposerOptions,
  };
}

const toAxiosError = (message: string, code: string, status?: number, data?: unknown): AxiosError => {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError(
    message,
    code,
    config,
    null,
    status === undefined ? undefined : { status, statusText: '', headers: {}, config, data }
  );
};

let cachedTurnsUrl: string | undefined;

/** Hosted serves the turns route on the app origin; local/self-host advertises a direct URL. */
async function resolveTurnsUrl(): Promise<string> {
  if (cachedTurnsUrl === undefined) {
    const { data } = await api.get<{ sseTurnsUrl?: string }>('/api/settings/serverConfig');
    cachedTurnsUrl = data?.sseTurnsUrl || TURNS_PATH;
  }
  return cachedTurnsUrl;
}

type TurnStarted = { questId: string; sessionId: string };

/**
 * POSTs the turn and reads the SSE only up to its `turn` event, then closes the stream: the turn keeps
 * running server-side (a client disconnect detaches it) and streams to the UI over the websocket.
 * Failures are raised as AxiosErrors so the composer's status-to-toast mapping applies unchanged.
 */
async function postTurn(body: ComposerTurnBody, timeoutMs: number): Promise<TurnStarted> {
  const url = await resolveTurnsUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const token = useAccessToken.getState().accessToken;

  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'X-Client-Name': 'b4m-web',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    } catch {
      const timedOut = controller.signal.aborted;
      throw toAxiosError(
        timedOut ? `timeout of ${timeoutMs}ms exceeded` : 'Network Error',
        timedOut ? AxiosError.ECONNABORTED : AxiosError.ERR_NETWORK
      );
    }

    if (!response.ok) {
      const data: unknown = await response.json().catch(() => undefined);
      throw toAxiosError(
        `Request failed with status code ${response.status}`,
        AxiosError.ERR_BAD_RESPONSE,
        response.status,
        data
      );
    }
    if (!response.body) throw toAxiosError('Network Error', AxiosError.ERR_NETWORK);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        const frames = buffered.split('\n\n');
        buffered = frames.pop() ?? '';
        for (const frame of frames) {
          const dataLine = frame.split('\n').find(line => line.startsWith('data:'));
          if (!dataLine) continue;
          const text = dataLine.slice(5).trim();
          if (text === '[DONE]') continue;
          let event: { type?: string; quest_id?: string; session_id?: string; error?: unknown };
          try {
            event = JSON.parse(text);
          } catch {
            continue;
          }
          if (event.type === 'turn' && event.quest_id && event.session_id) {
            return { questId: event.quest_id, sessionId: event.session_id };
          }
          if (event.type === 'error') {
            throw toAxiosError('The turn failed before it started', AxiosError.ERR_BAD_RESPONSE, 500, event);
          }
        }
      }
    } catch (error) {
      if (error instanceof AxiosError) throw error;
      throw toAxiosError(
        controller.signal.aborted ? `timeout of ${timeoutMs}ms exceeded` : 'Network Error',
        controller.signal.aborted ? AxiosError.ECONNABORTED : AxiosError.ERR_NETWORK
      );
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    throw toAxiosError('The turn stream ended before the turn started', AxiosError.ERR_BAD_RESPONSE, 502);
  } finally {
    clearTimeout(timer);
  }
}

export type ComposerTurnResult = { session: ISessionDocument; quest: IChatHistoryItemDocument };

/**
 * The turns-endpoint equivalent of POST /api/ai/llm for the composer: creates the session first when
 * there is none (agents, retention mode and project are session-creation inputs), then sends the turn
 * and resolves the session and quest documents the composer's optimistic flow expects.
 */
export async function sendComposerTurn(
  payload: LLMApiRequestBody,
  currentSession: ISessionDocument | null | undefined,
  timeoutMs: number
): Promise<ComposerTurnResult> {
  let session = currentSession ?? undefined;
  let createdSessionId: string | undefined;
  if (!session?.id) {
    const created = await api.post<ISessionDocument>(
      '/api/sessions/create',
      {
        name: NEW_SESSION_NAME,
        ...(payload.agentIds?.length ? { agentIds: payload.agentIds } : {}),
        ...(payload.retentionMode ? { retentionMode: payload.retentionMode } : {}),
        ...(payload.projectId ? { projectId: payload.projectId } : {}),
      },
      { timeout: timeoutMs }
    );
    session = created.data;
    createdSessionId = session.id;
  }

  let started: TurnStarted;
  try {
    started = await postTurn(buildComposerTurnBody(payload, session.id), timeoutMs);
  } catch (error) {
    // A refusal carries a status, so no turn started. /api/ai/llm creates the session only after its
    // gates pass, so drop the empty one rather than leave it in the sidebar. A timeout or network
    // error may still have started the turn, so those keep the session.
    if (createdSessionId && error instanceof AxiosError && error.response) {
      await api.delete(`/api/sessions/${createdSessionId}`).catch(() => undefined);
    }
    throw error;
  }
  const { data: quest } = await api.get<IChatHistoryItemDocument>(`/api/quests/${started.questId}`);
  return { session, quest };
}
