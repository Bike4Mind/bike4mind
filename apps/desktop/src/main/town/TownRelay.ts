import { isAxiosError } from 'axios';
import { NotAuthenticatedError, SessionRevokedError, type AuthenticatedApiClient } from '@bike4mind/client-auth';
import { townRequestSchema, type TownResponse } from '@shared/town';
import { townRouteFor, type TownRoute } from './townRoutes';
import { TownSlots } from './TownSlots';

export const TOWN_REQUEST_TIMEOUT_MS = 60_000;
export const TOWN_MAX_IN_FLIGHT = 12;
/** Requests held back while TOWN_MAX_IN_FLIGHT run; past this many they are refused. */
export const TOWN_MAX_QUEUED = 64;
const RESPONSE_LIMIT = 16 * 1024 * 1024;

const refused = (status: number, error: string): TownResponse => ({ ok: false, status, error });
const SIGNED_OUT = refused(401, 'You are signed out.');
const SESSION_CHANGED = refused(401, 'The account changed before this finished.');

/** The signed-in session a request belongs to; `signal` aborts when that session ends. */
export interface TownSessionScope {
  api: Pick<AuthenticatedApiClient, 'getAxiosInstance'>;
  signal: AbortSignal;
}

/**
 * The page's requests, made by main over the signed-in session: the allowlist, the caps and the
 * session check all sit here, whatever the renderer let through. Never throws.
 */
export class TownRelay {
  private readonly slots = new TownSlots(TOWN_MAX_IN_FLIGHT, TOWN_MAX_QUEUED);

  /** `scope` is null when signed out. */
  constructor(private readonly scope: () => TownSessionScope | null) {}

  async request(raw: unknown): Promise<TownResponse> {
    const request = townRequestSchema.safeParse(raw);
    if (!request.success) return refused(400, 'That request is not one this place takes.');
    const { method, path, body } = request.data;
    const route = townRouteFor(method, path);
    if (!route) return refused(403, 'This place does not reach that address.');

    let payload: string | undefined;
    try {
      payload = body === undefined || method === 'GET' ? undefined : JSON.stringify(body);
    } catch {
      return refused(400, 'The request body is not JSON.');
    }
    if (payload !== undefined && Buffer.byteLength(payload) > route.bodyLimit) {
      return refused(413, 'The request body is too large.');
    }

    const scope = this.scope();
    if (!scope) return SIGNED_OUT;
    const response = await this.slots.run(async () => {
      // The account may have changed while this one waited its turn, or while the server answered.
      if (scope.signal.aborted) return SESSION_CHANGED;
      const answered = await send(scope, method, route, payload);
      return scope.signal.aborted ? SESSION_CHANGED : answered;
    });
    return response ?? refused(429, 'Too many requests at once.');
  }
}

async function send(
  { api, signal }: TownSessionScope,
  method: string,
  route: TownRoute,
  payload: string | undefined
): Promise<TownResponse> {
  try {
    const response = await api.getAxiosInstance().request<unknown>({
      method,
      url: route.url,
      ...(payload === undefined ? {} : { data: payload, headers: { 'Content-Type': 'application/json' } }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TOWN_REQUEST_TIMEOUT_MS)]),
      // The session goes to the path that was allowed, never on to wherever it points.
      maxRedirects: 0,
      maxContentLength: RESPONSE_LIMIT,
    });
    const { status, data } = response;
    if (status === 204 || data === '' || data === undefined) return { ok: true, status };
    if (!isJson(response.headers['content-type'])) return refused(502, 'The server did not answer with JSON.');
    return { ok: true, status, data: route.narrow ? route.narrow(data) : data };
  } catch (error) {
    return failureOf(error, route);
  }
}

const isJson = (type: unknown) => typeof type === 'string' && /^application\/([\w.+-]+\+)?json\b/i.test(type);

/** The server's own status and JSON answer; a transport error carries no detail, since it can name the host. */
function failureOf(error: unknown, route: TownRoute): TownResponse {
  if (error instanceof NotAuthenticatedError || error instanceof SessionRevokedError) return SIGNED_OUT;
  const response = isAxiosError<unknown>(error) ? error.response : undefined;
  if (!response) return refused(0, 'The server could not be reached.');
  const { status, headers, data } = response;
  if (route.narrow || !isJson(headers['content-type'])) return refused(status, `The server answered ${status}.`);
  const named = typeof data === 'object' && data !== null && 'error' in data ? data.error : undefined;
  return { ...refused(status, typeof named === 'string' ? named : `The server answered ${status}.`), data };
}
