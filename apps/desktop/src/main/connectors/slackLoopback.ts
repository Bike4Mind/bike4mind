import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { SLACK_DESKTOP_LOOPBACK_PATH, SLACK_DESKTOP_SEALED_CODE_PARAM } from '@bike4mind/common/slack/userLink';

/** What the browser brought back: Slack's one-time code as the server sealed it for this flow, or the reason there is none. */
export type SlackAnswer = { sealedCode: string } | { error: string };

/** How it ended, for the page the browser is left on. */
export type SlackOutcome = 'linked' | 'cancelled' | 'failed' | 'stopped';

const PAGES: Record<SlackOutcome, { title: string; body: string }> = {
  linked: { title: 'Slack is connected', body: 'You can close this tab and go back to Bike4Mind.' },
  cancelled: { title: 'Slack was not connected', body: 'You cancelled in Slack. Go back to Bike4Mind to try again.' },
  failed: { title: 'Slack was not connected', body: 'Go back to Bike4Mind to try again.' },
  stopped: { title: 'Bike4Mind is no longer waiting for this page', body: 'Go back to Bike4Mind and connect again.' },
};

function pageHtml(outcome: SlackOutcome): string {
  const { title, body } = PAGES[outcome];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;text-align:center}main{padding:2rem}h1{font-size:1.375rem;margin:0 0 .5rem}p{margin:0;opacity:.75}
</style></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  Connection: 'close',
};

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface SlackLoopback {
  port: number;
  close(): void;
}

/**
 * Listens on this computer only for the browser coming back from Slack. Nothing but a GET of the one
 * path carrying `expectedState()` is answered, and `onAnswer` runs once however often the page loads.
 */
export async function listenForSlack({
  expectedState,
  onAnswer,
}: {
  expectedState(): string | null;
  onAnswer(answer: SlackAnswer): Promise<SlackOutcome>;
}): Promise<SlackLoopback> {
  let outcome: Promise<SlackOutcome> | null = null;
  let host = '';
  const server = createServer((req, res) => {
    const url = req.url && URL.canParse(req.url, `http://${host}`) ? new URL(req.url, `http://${host}`) : null;
    const expected = expectedState();
    const sealedCode = url?.searchParams.get(SLACK_DESKTOP_SEALED_CODE_PARAM);
    const error = url?.searchParams.get('error');
    if (
      req.method !== 'GET' ||
      req.headers.host !== host ||
      url?.pathname !== SLACK_DESKTOP_LOOPBACK_PATH ||
      !expected ||
      !sameText(url.searchParams.get('state') ?? '', expected) ||
      !(sealedCode || error)
    ) {
      res.writeHead(404, { Connection: 'close' }).end();
      return;
    }
    outcome ??= onAnswer(error || !sealedCode ? { error: error ?? 'oauth_error' } : { sealedCode }).catch(
      () => 'failed' as const
    );
    void outcome.then(result => res.writeHead(200, HEADERS).end(pageHtml(result)));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  host = `127.0.0.1:${address.port}`;
  return {
    port: address.port,
    close: () => {
      server.close();
      server.closeIdleConnections();
    },
  };
}
