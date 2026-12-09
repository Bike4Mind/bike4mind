import type { ProbeContext } from '../../registry';

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

/** A clock that returns the given readings in order, then repeats the last. */
export function clock(...readings: number[]): () => number {
  let index = 0;
  return () => readings[Math.min(index++, readings.length - 1)];
}

export function makeContext(overrides: Partial<ProbeContext> = {}): ProbeContext {
  const unexpected = async (): Promise<Response> => {
    throw new Error('unexpected fetch');
  };
  return {
    fetch: unexpected as typeof fetch,
    vendorFetch: unexpected as typeof fetch,
    nowMs: () => 0,
    sleep: async () => undefined,
    appHealthUrl: 'https://app.example.test/api/health',
    chatCompletionBaseUrl: 'https://chat.example.test',
    wsGatewayHealthUrl: 'http://ws.example.test:3001/health',
    serverStatus: 'live',
    vendorFeedsEnabled: true,
    integrationHealth: { latest: async () => null, lastSeenRowId: () => null },
    external: null,
    mail: null,
    generationJobs: null,
    files: null,
    agentQueue: null,
    realtimeAlarms: null,
    sites: { website: null, docs: null },
    oidcDiscoveryUrl: null,
    providerKeys: null,
    ...overrides,
  };
}
