import { api } from '@client/app/contexts/ApiContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { useStreamingState } from '@client/app/hooks/useStreamingState';
import type {
  FreeTierDailyCreditHeader,
  IChatHistoryItemDocument,
  ISessionDocument,
  LLMApiRequestBody,
  SessionTurnComposerOptions,
  SessionTurnModelSwitch,
  SessionTurnRequest,
} from '@bike4mind/common';
import { AxiosError, AxiosHeaders } from 'axios';

// Same-origin only: hosted serves this path via the CloudFront router, local and self-host via the
// next.config rewrite to pages/api/turns-proxy.ts.
const TURNS_PATH = '/api/v1/turns';
// Any authenticated route works: a 401 on it runs the shared axios refresh-and-retry that fetch lacks.
const TOKEN_REFRESH_PROBE_PATH = '/api/v1/client-config';
const NEW_SESSION_NAME = 'New Notebook';

type ComposerTurnBody = SessionTurnRequest & { composer: SessionTurnComposerOptions };
/** `modelTrial` asks the server to run the turn as a free try of the payload's model. */
type ComposerTurnOptions = { modelTrial?: boolean };

/** Splits the composer's llm.ts payload into the public turn request plus the `composer` extras. */
export function buildComposerTurnBody(
  payload: LLMApiRequestBody,
  sessionId: string,
  { modelTrial }: ComposerTurnOptions = {}
): ComposerTurnBody {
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
    composer: {
      ...composerFields,
      params: llmParams,
      allowModelSwitch: true,
      ...(modelTrial ? { modelTrial: true } : {}),
    } as SessionTurnComposerOptions,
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

/** Today's free-tier credits, measured before the turn that reported them ran. */
export type ComposerDailyAllowance = {
  remainingCredits: number;
  /** Epoch ms of the UTC midnight the allowance resets at. */
  resetAt: number;
};

type TurnStarted = {
  questId: string;
  sessionId: string;
  modelSwitch?: SessionTurnModelSwitch;
  dailyAllowance?: ComposerDailyAllowance;
};

const REMAINING_HEADER: FreeTierDailyCreditHeader = 'X-Daily-Credits-Remaining';
const RESET_HEADER: FreeTierDailyCreditHeader = 'X-Daily-Credits-Reset';

/** The daily allowance on a turn's response, or undefined when no daily cap applied to it. */
function readDailyAllowance(headers: Headers): ComposerDailyAllowance | undefined {
  const remaining = headers.get(REMAINING_HEADER);
  const reset = headers.get(RESET_HEADER);
  if (!remaining || !reset) return undefined;
  const remainingCredits = Number(remaining);
  const resetAt = Number(reset) * 1000;
  return Number.isFinite(remainingCredits) && Number.isFinite(resetAt) ? { remainingCredits, resetAt } : undefined;
}

/**
 * POSTs the turn and reads the SSE only up to its `turn` event, then closes the stream: the turn keeps
 * running server-side (a client disconnect detaches it) and streams to the UI over the websocket.
 * Failures are raised as AxiosErrors so the composer's status-to-toast mapping applies unchanged.
 */
async function postTurn(body: ComposerTurnBody, timeoutMs: number): Promise<TurnStarted> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const requestTurn = async (): Promise<Response> => {
    const token = useAccessToken.getState().accessToken;
    try {
      return await fetch(TURNS_PATH, {
        method: 'POST',
        signal: controller.signal,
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
  };

  try {
    let response = await requestTurn();
    if (response.status === 401) {
      await api.get(TOKEN_REFRESH_PROBE_PATH, { signal: controller.signal }).catch(() => undefined);
      response = await requestTurn();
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
          let event: {
            type?: string;
            quest_id?: string;
            session_id?: string;
            model_switch?: SessionTurnModelSwitch;
            error?: unknown;
          };
          try {
            event = JSON.parse(text);
          } catch {
            continue;
          }
          if (event.type === 'turn' && event.quest_id && event.session_id) {
            return {
              questId: event.quest_id,
              sessionId: event.session_id,
              modelSwitch: event.model_switch,
              dailyAllowance: readDailyAllowance(response.headers),
            };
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

/** `streamingStarted`: the session was already marked streaming before the POST, so the caller must not restart it. */
export type ComposerTurnResult = {
  session: ISessionDocument;
  quest: IChatHistoryItemDocument;
  streamingStarted: true;
  /** Set when the daily free limit moved this turn to a cheap-lane model. */
  modelSwitch?: SessionTurnModelSwitch;
  /** Set when a free-tier daily cap applied to this turn. */
  dailyAllowance?: ComposerDailyAllowance;
};

/**
 * Sends a composer turn through POST /api/v1/turns: creates the session first when
 * there is none (agents, retention mode and project are session-creation inputs), then sends the turn
 * and resolves the session and quest documents the composer's optimistic flow expects. `timeoutMs` is one
 * budget for the whole sequence. The quest is the read document, or a running stub when that read fails.
 */
export async function sendComposerTurn(
  payload: LLMApiRequestBody,
  currentSession: ISessionDocument | null | undefined,
  timeoutMs: number,
  options: ComposerTurnOptions = {}
): Promise<ComposerTurnResult> {
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(deadline - Date.now(), 1);
  let session = currentSession ?? undefined;
  let createdSessionId: string | undefined;
  if (!session?.id) {
    // The workbench is seeded at create, as the legacy /api/ai/llm path does: a turn on an existing
    // session never pins fabFileIds, so a file left out here drops out of the chat after this turn.
    const knowledgeIds = [...new Set(payload.fabFileIds ?? [])];
    const created = await api.post<ISessionDocument>(
      '/api/sessions/create',
      {
        name: NEW_SESSION_NAME,
        ...(knowledgeIds.length ? { knowledgeIds } : {}),
        ...(payload.agentIds?.length ? { agentIds: payload.agentIds } : {}),
        ...(payload.retentionMode ? { retentionMode: payload.retentionMode } : {}),
        ...(payload.projectId ? { projectId: payload.projectId } : {}),
      },
      { timeout: remainingMs() }
    );
    session = created.data;
    createdSessionId = session.id;
  }

  // The answer can finish before this call resolves, so the real session is marked streaming before
  // the POST rather than after the response, where a finished turn would leave it streaming for good.
  const streaming = useStreamingState.getState();
  streaming.startStreaming(session.id);

  let started: TurnStarted;
  try {
    started = await postTurn(buildComposerTurnBody(payload, session.id, options), remainingMs());
  } catch (error) {
    streaming.resetStreaming(session.id);
    // A 4xx is a refusal from before the turn was created, and the session is created only
    // after its gates pass, so drop the empty one rather than leave it in the sidebar. A 5xx, timeout or
    // network error may follow a quest that already exists, so those keep the session.
    const status = error instanceof AxiosError ? error.response?.status : undefined;
    if (createdSessionId && status !== undefined && status >= 400 && status < 500) {
      await api.delete(`/api/sessions/${createdSessionId}`).catch(() => undefined);
    }
    throw error;
  }
  // The read can return a running snapshot taken before the stream finished; the cache guards tolerate that.
  // It still lets an already-ended turn reach a new notebook, whose frames are dropped while it is on its
  // optimistic id. A failed read must not fail a turn that started, so it falls back to a running stub.
  const stub = { id: started.questId, sessionId: started.sessionId, status: 'running' } as IChatHistoryItemDocument;
  const { data: quest } = await api
    .get<IChatHistoryItemDocument>(`/api/quests/${started.questId}`, { timeout: remainingMs() })
    .catch(() => ({ data: stub }));
  return {
    session,
    quest,
    streamingStarted: true,
    ...(started.modelSwitch ? { modelSwitch: started.modelSwitch } : {}),
    ...(started.dailyAllowance ? { dailyAllowance: started.dailyAllowance } : {}),
  };
}
