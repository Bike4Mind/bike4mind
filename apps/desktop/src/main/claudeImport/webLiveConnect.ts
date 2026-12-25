/** What a realtime connect URL is made from; AuthenticatedApiClient satisfies it. */
export interface LiveApi {
  get<T>(url: string): Promise<T>;
  post<T>(url: string, data?: unknown): Promise<T>;
}

/** A single-use connect URL: the realtime endpoint the server names, with a fresh ticket. */
export async function webLiveConnectUrl(api: LiveApi | null): Promise<string> {
  if (!api) throw new Error('signed out');
  const [config, minted] = await Promise.all([
    api.get<{ websocketUrl?: unknown }>('/api/settings/serverConfig'),
    api.post<{ ticket?: unknown }>('/api/websocket/ticket'),
  ]);
  if (typeof config?.websocketUrl !== 'string' || !config.websocketUrl) throw new Error('no websocket URL');
  if (typeof minted?.ticket !== 'string' || !minted.ticket) throw new Error('no connect ticket');
  const url = new URL(config.websocketUrl);
  url.searchParams.set('ticket', minted.ticket);
  return url.toString();
}
