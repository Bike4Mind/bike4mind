import { describe, expect, it, vi } from 'vitest';
import { createMailpitClient, extractCode, MAILBOX_MAX_RESPONSE_BYTES, readableText } from './mailbox';

const MAILBOX_URL = 'http://localhost:8025';
const EMAIL = 'demo@acme-notes.test';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function searchResult(messages: Array<{ ID: string; To: string[]; Snippet?: string }>) {
  return {
    total: messages.length,
    messages: messages.map(message => ({
      ...message,
      To: message.To.map(address => ({ Name: '', Address: address })),
    })),
  };
}

const signal = () => new AbortController().signal;

describe('createMailpitClient', () => {
  it('searches by recipient and keeps only exact recipients, with snippets', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        searchResult([
          { ID: 'a1', To: ['Demo@Acme-Notes.test'], Snippet: 'Your code is 123456' },
          { ID: 'b2', To: ['other+demo@acme-notes.test'] },
        ])
      )
    );
    const client = createMailpitClient(MAILBOX_URL, { fetchImpl });

    const messages = await client.messagesTo(EMAIL, signal());

    expect(messages).toEqual([{ id: 'a1', snippet: 'Your code is 123456' }]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${MAILBOX_URL}/api/v1/search?query=${encodeURIComponent(`to:"${EMAIL}"`)}&limit=20`);
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('only ever issues GET requests to search and raw source, which leave messages unread', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      String(url).includes('/raw')
        ? new Response('Content-Type: text/plain\r\n\r\nCode 654321')
        : jsonResponse(searchResult([{ ID: 'a1', To: [EMAIL] }]))
    );
    const client = createMailpitClient(MAILBOX_URL, { fetchImpl });

    await client.messagesTo(EMAIL, signal());
    await client.readText('a1', signal());

    const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(calls.map(([url]) => new URL(url).pathname)).toEqual(['/api/v1/search', '/api/v1/message/a1/raw']);
    expect(calls.every(([, init]) => init.method === undefined)).toBe(true);
  });

  it('refuses a mailbox url that is not local or not http(s)', () => {
    expect(() => createMailpitClient('http://mail.example.com:8025')).toThrow(/not a local/);
    expect(() => createMailpitClient('file:///tmp/mail')).toThrow(/not a local/);
  });

  it('refuses a message id that could leave the message path', async () => {
    const fetchImpl = vi.fn(async () => new Response(''));
    const client = createMailpitClient(MAILBOX_URL, { fetchImpl });

    await expect(client.readText('../messages', signal())).rejects.toThrow(/invalid message id/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a body over the size cap even without a Content-Length', async () => {
    const big = 'x'.repeat(MAILBOX_MAX_RESPONSE_BYTES + 1);
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(big));
              controller.close();
            },
          })
        )
    );
    const client = createMailpitClient(MAILBOX_URL, { fetchImpl });

    await expect(client.messagesTo(EMAIL, signal())).rejects.toThrow(/more than/);
  });

  it('rejects a response in an unexpected shape or not JSON', async () => {
    const shaped = createMailpitClient(MAILBOX_URL, { fetchImpl: async () => jsonResponse({ items: [] }) });
    await expect(shaped.messagesTo(EMAIL, signal())).rejects.toThrow(/unexpected shape/);
    const html = createMailpitClient(MAILBOX_URL, { fetchImpl: async () => new Response('<html>') });
    await expect(html.messagesTo(EMAIL, signal())).rejects.toThrow(/other than JSON/);
  });

  it('keeps the address out of a network error', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      throw new TypeError(`fetch failed for ${String(url)}`);
    });
    const client = createMailpitClient(MAILBOX_URL, { fetchImpl });

    const failure = client.messagesTo(EMAIL, signal());

    await expect(failure).rejects.toThrow(`Could not reach the local mailbox at ${MAILBOX_URL}.`);
    await expect(failure).rejects.not.toThrow(/acme-notes/);
  });

  it('passes an abort through as the abort', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn(async () => jsonResponse(searchResult([])));
    const client = createMailpitClient(MAILBOX_URL, { fetchImpl });

    await expect(client.messagesTo(EMAIL, controller.signal)).rejects.toThrow(/abort/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('readableText', () => {
  it('prefers the text part of a multipart message and decodes quoted-printable', () => {
    const raw = [
      'Content-Type: multipart/alternative; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/html',
      '',
      '<p>html 111111</p>',
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Your code is 4321=',
      '98 =3D done',
      '--b1--',
      '',
    ].join('\r\n');

    expect(readableText(raw).trim()).toBe('Your code is 432198 = done');
  });

  it('falls back to the HTML part without markup, styles or scripts', () => {
    const body = Buffer.from(
      '<style>.a{color:#123456}</style><script>var x=222222</script><b>Code: 908172</b>'
    ).toString('base64');
    const raw = ['Content-Type: text/html', 'Content-Transfer-Encoding: base64', '', body].join('\r\n');

    const text = readableText(raw);
    expect(text).toContain('908172');
    expect(text).not.toContain('123456');
    expect(text).not.toContain('222222');
  });
});

describe('extractCode', () => {
  it('finds the first standalone run of exactly the given length', () => {
    expect(extractCode('Order 1234567, code 123456, again 654321', 6)).toBe('123456');
    expect(extractCode('id abc123456 and 12345', 6)).toBeNull();
    expect(extractCode('pin 4821', 4)).toBe('4821');
  });

  it('refuses a length outside the schema range', () => {
    expect(() => extractCode('123', 3)).toThrow();
    expect(() => extractCode('123', 6.5)).toThrow();
  });
});
