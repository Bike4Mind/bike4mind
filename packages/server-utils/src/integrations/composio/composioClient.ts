export const COMPOSIO_API_BASE_URL = 'https://backend.composio.dev/api/v3.1';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PAGES = 10;

export const COMPOSIO_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface ComposioConnectedAccount {
  id: string;
  status: string;
  toolkit: string;
}

export interface ComposioTool {
  slug: string;
  name: string;
  description: string;
  toolkit: string;
  inputParameters: Record<string, unknown>;
  tags: string[];
}

export type ComposioExecuteResult =
  { outcome: 'completed'; data: unknown } | { outcome: 'failed' | 'blocked'; error: string };

export interface ComposioSessionScope {
  toolkits: readonly string[];
  /** Tool slugs per toolkit; the session offers nothing else. */
  tools: Readonly<Record<string, readonly string[]>>;
}

export class ComposioApiError extends Error {
  constructor(
    readonly status: number,
    path: string
  ) {
    super(`Composio request ${path} failed with HTTP ${status}`);
    this.name = 'ComposioApiError';
  }
}

interface RawAccount {
  id?: unknown;
  status?: unknown;
  user_id?: unknown;
  toolkit?: { slug?: unknown };
}

interface RawTool {
  slug?: unknown;
  name?: unknown;
  description?: unknown;
  toolkit?: { slug?: unknown };
  input_parameters?: unknown;
  tags?: unknown;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * A thin client over the Composio v3.1 REST API. The API key acts for every user id in the
 * project, so callers pass a user id taken from the authenticated session only.
 */
export class ComposioClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly baseUrl: string = COMPOSIO_API_BASE_URL
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'x-api-key': this.apiKey,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new ComposioApiError(response.status, path.split('?')[0]);
    return (await response.json()) as T;
  }

  async createSession(userId: string, scope: ComposioSessionScope): Promise<string> {
    const tools = Object.fromEntries(
      Object.entries(scope.tools).map(([toolkit, slugs]) => [toolkit, { enable: slugs }])
    );
    const { session_id } = await this.request<{ session_id?: unknown }>('POST', '/tool_router/session', {
      user_id: userId,
      toolkits: { enable: scope.toolkits },
      tools,
    });
    if (typeof session_id !== 'string' || !session_id) throw new Error('Composio returned no session id');
    return session_id;
  }

  /** A hosted Connect Link for one toolkit; Composio sends the browser to `callbackUrl` afterwards. */
  async createConnectLink(
    userId: string,
    toolkit: string,
    callbackUrl: string
  ): Promise<{ redirectUrl: string; connectedAccountId: string }> {
    const sessionId = await this.createSession(userId, { toolkits: [toolkit], tools: {} });
    const link = await this.request<{ redirect_url?: unknown; connected_account_id?: unknown }>(
      'POST',
      `/tool_router/session/${encodeURIComponent(sessionId)}/link`,
      { toolkit, callback_url: callbackUrl }
    );
    const redirectUrl = str(link.redirect_url);
    if (!/^https:\/\//i.test(redirectUrl)) throw new Error('Composio returned no usable connect link');
    return { redirectUrl, connectedAccountId: str(link.connected_account_id) };
  }

  async listConnectedAccounts(
    userId: string,
    filter: { toolkits?: readonly string[]; statuses?: readonly string[]; ids?: readonly string[] } = {}
  ): Promise<ComposioConnectedAccount[]> {
    const accounts: ComposioConnectedAccount[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ limit: '100' });
      params.append('user_ids', userId);
      for (const toolkit of filter.toolkits ?? []) params.append('toolkit_slugs', toolkit);
      for (const status of filter.statuses ?? []) params.append('statuses', status);
      for (const id of filter.ids ?? []) params.append('connected_account_ids', id);
      if (cursor) params.set('cursor', cursor);
      const body = await this.request<{ items?: RawAccount[]; next_cursor?: unknown }>(
        'GET',
        `/connected_accounts?${params.toString()}`
      );
      for (const item of body.items ?? []) {
        // user_id is deprecated in the response; when it is present it must still match.
        if (item.user_id !== undefined && item.user_id !== null && item.user_id !== userId) continue;
        const account = { id: str(item.id), status: str(item.status), toolkit: str(item.toolkit?.slug).toLowerCase() };
        if (!account.id) continue;
        if (filter.ids && !filter.ids.includes(account.id)) continue;
        if (filter.statuses && !filter.statuses.includes(account.status)) continue;
        if (filter.toolkits && !filter.toolkits.includes(account.toolkit)) continue;
        accounts.push(account);
      }
      cursor = typeof body.next_cursor === 'string' && body.next_cursor ? body.next_cursor : undefined;
      if (!cursor) break;
    }
    return accounts;
  }

  /** The account when it belongs to `userId` (and is in one of `statuses`, when given), else null. */
  async findUserAccount(
    userId: string,
    connectedAccountId: string,
    filter: { toolkit?: string; statuses?: readonly string[] } = {}
  ): Promise<ComposioConnectedAccount | null> {
    if (!COMPOSIO_ACCOUNT_ID_PATTERN.test(connectedAccountId)) return null;
    const [account] = await this.listConnectedAccounts(userId, {
      ids: [connectedAccountId],
      ...(filter.toolkit ? { toolkits: [filter.toolkit] } : {}),
      ...(filter.statuses ? { statuses: filter.statuses } : {}),
    });
    return account ?? null;
  }

  /** Deletes the user's account and revokes the provider credentials; false when it is not theirs. */
  async disconnect(userId: string, connectedAccountId: string): Promise<boolean> {
    const account = await this.findUserAccount(userId, connectedAccountId);
    if (!account) return false;
    await this.request('DELETE', `/connected_accounts/${encodeURIComponent(account.id)}?revoke_on_delete=true`);
    return true;
  }

  async listSessionTools(sessionId: string): Promise<ComposioTool[]> {
    const body = await this.request<{ items?: RawTool[] }>(
      'GET',
      `/tool_router/session/${encodeURIComponent(sessionId)}/tools?limit=500`
    );
    return (body.items ?? []).flatMap(item => {
      const slug = str(item.slug);
      if (!slug) return [];
      const inputParameters =
        item.input_parameters && typeof item.input_parameters === 'object'
          ? (item.input_parameters as Record<string, unknown>)
          : { type: 'object', properties: {} };
      return [
        {
          slug,
          name: str(item.name) || slug,
          description: str(item.description),
          toolkit: str(item.toolkit?.slug).toLowerCase(),
          inputParameters,
          tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === 'string') : [],
        },
      ];
    });
  }

  async executeInSession(
    sessionId: string,
    toolSlug: string,
    args: Record<string, unknown>
  ): Promise<ComposioExecuteResult> {
    const body = await this.request<{ result_type?: unknown; data?: unknown; error?: unknown; message?: unknown }>(
      'POST',
      `/tool_router/session/${encodeURIComponent(sessionId)}/execute`,
      { tool_slug: toolSlug, arguments: args }
    );
    if (body.result_type === 'completed' && !body.error) return { outcome: 'completed', data: body.data };
    return {
      outcome: body.result_type === 'blocked' ? 'blocked' : 'failed',
      error: str(body.error) || str(body.message) || 'The tool call failed',
    };
  }
}
