import { describe, expect, it, vi } from 'vitest';
import { createMailpitClient, extractCode, MAILBOX_MAX_RESPONSE_BYTES, readableText, stripHtml } from './mailbox';

const MAILBOX_URL = 'http://localhost:8025';
const EMAIL = 'demo@acme-notes.test';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function searchResult(messages: Array<{ ID: string; To: string[]; Snippet?: string; Created?: string }>) {
  return {
    total: messages.length,
    messages: messages.map(message => ({
      Created: CREATED,
      ...message,
      To: message.To.map(address => ({ Name: '', Address: address })),
    })),
  };
}

const CREATED = '2026-12-07T10:00:00.000Z';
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

    expect(messages).toEqual([{ id: 'a1', created: Date.parse(CREATED), snippet: 'Your code is 123456' }]);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const requested = new URL(url);
    expect(requested.pathname).toBe('/api/v1/search');
    expect(requested.searchParams.get('query')).toBe(`to:"${EMAIL}"`);
    expect(requested.searchParams.get('limit')).toBe('50');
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

  it.each([
    'http://mail.example.com:8025',
    'file:///tmp/mail',
    'http://mail.localhost:8025',
    'http://mail.test:8025',
    'http://0.0.0.0:8025',
  ])('refuses mailbox url %s, which is not http(s) on a loopback host', url => {
    expect(() => createMailpitClient(url)).toThrow(/^Refused/);
  });

  it.each(['http://localhost:8025/mailpit/', 'http://localhost:8025/mailpit'])(
    'keeps every request under the webroot of %s',
    async base => {
      const fetchImpl = vi.fn(async (url: string | URL | Request) =>
        String(url).includes('/raw')
          ? new Response('Content-Type: text/plain\r\n\r\nCode 654321')
          : jsonResponse(searchResult([{ ID: 'a1', To: [EMAIL] }]))
      );
      const client = createMailpitClient(base, { fetchImpl });

      await client.messagesTo(EMAIL, signal());
      await client.readText('a1', signal());

      const paths = (fetchImpl.mock.calls as unknown as Array<[string]>).map(([url]) => new URL(url).pathname);
      expect(paths).toEqual(['/mailpit/api/v1/search', '/mailpit/api/v1/message/a1/raw']);
    }
  );

  it('drops a message whose Created time does not parse', async () => {
    const client = createMailpitClient(MAILBOX_URL, {
      fetchImpl: async () => jsonResponse(searchResult([{ ID: 'a1', To: [EMAIL], Created: 'yesterday' }])),
    });
    await expect(client.messagesTo(EMAIL, signal())).resolves.toEqual([]);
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

describe('stripHtml', () => {
  it('stays linear on a body of unclosed tags', () => {
    const started = performance.now();
    const text = stripHtml('<'.repeat(200_000));
    // Generous for a loaded machine, yet far below a quadratic scan of this input (over a minute).
    expect(performance.now() - started).toBeLessThan(5000);
    expect(text.length).toBeLessThan(10);
  });

  it('caps the text it strips', () => {
    expect(stripHtml(`<p>${'a'.repeat(200_000)}</p>`).length).toBeLessThanOrEqual(64 * 1024 + 2);
  });
});

describe('extractCode', () => {
  it('prefers a candidate next to a code keyword over an earlier one', () => {
    expect(extractCode('Order 123456 shipped. Your verification code: 654321', 6)).toEqual({
      kind: 'code',
      code: '654321',
      nearKeyword: true,
    });
    expect(extractCode('OTP 4821 for your account 9999', 4)).toMatchObject({ code: '4821', nearKeyword: true });
  });

  it('takes a lone candidate without a keyword', () => {
    expect(extractCode('Welcome back: 135790', 6)).toEqual({ kind: 'code', code: '135790', nearKeyword: false });
  });

  it('refuses to guess between distinct candidates with no keyword nearby', () => {
    expect(extractCode('Ref 123456 and 654321', 6)).toEqual({ kind: 'ambiguous' });
    expect(extractCode('Ref 123456 and 123456 again', 6)).toMatchObject({ kind: 'code', code: '123456' });
  });

  it('accepts two halves split by one space or hyphen and normalises them', () => {
    expect(extractCode('Your code is 123 456', 6)).toMatchObject({ code: '123456' });
    expect(extractCode('Your code is 123-456', 6)).toMatchObject({ code: '123456' });
    expect(extractCode('Your code is 12-345', 5)).toMatchObject({ code: '12345' });
  });

  it('skips runs inside words, decimals and longer numbers', () => {
    expect(extractCode('code abc123456', 6)).toEqual({ kind: 'none' });
    expect(extractCode('code total 123456.78', 6)).toEqual({ kind: 'none' });
    expect(extractCode('code 0.123456', 6)).toEqual({ kind: 'none' });
    expect(extractCode('code 1234567 or 12345', 6)).toEqual({ kind: 'none' });
    expect(extractCode('call 555-123-4567 for help', 6)).toEqual({ kind: 'none' });
  });

  it('stays fast on a long body of digits and keywords', () => {
    const started = performance.now();
    extractCode('code 1 '.repeat(50_000), 6);
    // Generous for a loaded machine, yet far below a quadratic scan of this input (over a minute).
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('refuses a length outside the schema range', () => {
    expect(() => extractCode('123', 3)).toThrow();
    expect(() => extractCode('123', 6.5)).toThrow();
  });
});
