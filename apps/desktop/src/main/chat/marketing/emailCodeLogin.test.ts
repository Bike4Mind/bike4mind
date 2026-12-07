import { describe, expect, it, vi } from 'vitest';
import type { BrowserPage } from '../tools/types';
import {
  CODE_POLL_ATTEMPTS,
  CODE_POLL_INTERVAL_MS,
  performEmailCodeLogin,
  type EmailCodeLoginInput,
} from './emailCodeLogin';
import { createMailpitClient } from './mailbox';

const APP_URL = 'http://localhost:4100';
const MAILBOX_URL = 'http://localhost:8025';
const EMAIL = 'demo@acme-notes.test';
const STALE_CODE = '111111';
const CODE = '246810';

type Message = { ID: string; To: string; Snippet: string };
type Mailbox = { messages: Message[]; searches: number };

/** A fake Mailpit over `fetch`: search lists `mailbox.messages`, newest first; raw returns the snippet. */
function fakeMailpit(mailbox: Mailbox): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/v1/search') {
      mailbox.searches += 1;
      const messages = mailbox.messages.map(message => ({
        ID: message.ID,
        To: [{ Name: '', Address: message.To }],
        Snippet: message.Snippet,
      }));
      return new Response(JSON.stringify({ total: messages.length, messages }));
    }
    const id = /^\/api\/v1\/message\/([^/]+)\/raw$/.exec(url.pathname)?.[1];
    const message = mailbox.messages.find(entry => entry.ID === id);
    if (!message) return new Response('not found', { status: 404 });
    return new Response(`Content-Type: text/plain\r\n\r\n${message.Snippet}`);
  }) as typeof fetch;
}

type CodePage = BrowserPage & { url: string; submits: number };

const EMAIL_FORM = [
  { ref: '1', kind: 'click' as const, element: 'a', label: 'Home' },
  { ref: '2', kind: 'type' as const, element: 'input' as const, label: 'Email', inputType: 'email' },
];
const CODE_FORM = [
  { ref: '4', kind: 'type' as const, element: 'input' as const, label: 'Search', inputType: 'text' },
  { ref: '5', kind: 'type' as const, element: 'input' as const, label: 'One-time code', inputType: 'tel' },
];

interface PageOptions {
  redirectTo?: string;
  /** Runs when the email form is submitted, e.g. to deliver the code mail. */
  onEmailSubmit?: () => void;
  codeForm?: typeof CODE_FORM;
  fill?: (ref: string, text: string) => Promise<string>;
}

function codePage(options: PageOptions = {}): CodePage {
  const page: CodePage = {
    url: '',
    submits: 0,
    currentUrl: () => page.url,
    frameUrls: () => [page.url],
    navigate: vi.fn(async (url: string) => {
      page.url = options.redirectTo ?? url;
      return { url: page.url, title: 'Sign in', status: 200 };
    }),
    stop: vi.fn(),
    back: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => ({
      url: page.url,
      title: 'Sign in',
      text: '',
      truncated: false,
      model: {
        url: page.url,
        title: 'Sign in',
        capturedAt: '2026-12-07T00:00:00.000Z',
        blocks: [],
        actions: page.submits === 0 ? EMAIL_FORM : (options.codeForm ?? CODE_FORM),
        claims: [],
        truncated: false,
      },
    })),
    click: vi.fn(async () => ''),
    scroll: vi.fn(async () => ''),
    fill: vi.fn(options.fill ?? (async () => 'filled')),
    press: vi.fn(async () => {
      page.submits += 1;
      if (page.submits === 1) {
        page.url = `${APP_URL}/login/verify`;
        options.onEmailSubmit?.();
      } else {
        page.url = `${APP_URL}/notes`;
      }
    }),
    screenshot: vi.fn(async () => Buffer.from('png')),
    evaluate: vi.fn(async () => null),
    drainEvents: () => [],
    settle: vi.fn(async () => undefined),
    setViewport: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return page;
}

interface SetupOptions extends PageOptions {
  existing?: Message[];
  /** Arrives in the mailbox when the email form is submitted. */
  deliver?: Message;
  sleep?: EmailCodeLoginInput['sleep'];
  signal?: AbortSignal;
}

function setup(options: SetupOptions = {}) {
  const mailbox: Mailbox = { messages: [...(options.existing ?? [])], searches: 0 };
  const { deliver } = options;
  const page = codePage({
    ...options,
    onEmailSubmit: deliver ? () => mailbox.messages.unshift(deliver) : options.onEmailSubmit,
  });
  const sleep = vi.fn(options.sleep ?? (async () => undefined));
  const input: EmailCodeLoginInput = {
    appUrl: APP_URL,
    path: '/login',
    email: EMAIL,
    codeLength: 6,
    mailbox: createMailpitClient(MAILBOX_URL, { fetchImpl: fakeMailpit(mailbox) }),
    signal: options.signal ?? new AbortController().signal,
    sleep,
  };
  return { mailbox, page, sleep, input };
}

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  const reason = await promise.then(
    () => null,
    (error: unknown) => error
  );
  if (!(reason instanceof Error)) throw new Error('expected a rejection with an Error');
  return reason;
}

describe('performEmailCodeLogin', () => {
  it('submits the email, reads the new code from the mailbox and enters it in the code field', async () => {
    const harness = setup({
      deliver: { ID: 'new1', To: EMAIL, Snippet: `Your sign-in code is ${CODE}.` },
    });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.navigate).toHaveBeenCalledWith(`${APP_URL}/login`);
    expect(harness.page.fill).toHaveBeenNthCalledWith(1, '2', EMAIL);
    expect(harness.page.fill).toHaveBeenNthCalledWith(2, '5', CODE);
    expect(harness.page.press).toHaveBeenCalledTimes(2);
    expect(harness.sleep).toHaveBeenCalledWith(CODE_POLL_INTERVAL_MS, harness.input.signal);
    const outsideFill = JSON.stringify([
      vi.mocked(harness.page.navigate).mock.calls,
      vi.mocked(harness.page.evaluate).mock.calls,
      vi.mocked(harness.page.press).mock.calls,
    ]);
    expect(outsideFill).not.toContain(EMAIL);
    expect(outsideFill).not.toContain(CODE);
  });

  it('never uses a code from a message that was already in the mailbox before the submit', async () => {
    const stale = { ID: 'old1', To: EMAIL, Snippet: `Your sign-in code is ${STALE_CODE}.` };
    const harness = setup({
      existing: [stale],
      deliver: { ID: 'new1', To: EMAIL, Snippet: `Your sign-in code is ${CODE}.` },
    });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
    expect(harness.page.fill).not.toHaveBeenCalledWith(expect.anything(), STALE_CODE);
  });

  it('ignores a new message addressed to someone else', async () => {
    const harness = setup({
      deliver: { ID: 'new1', To: 'other@acme-notes.test', Snippet: `Code ${CODE}` },
    });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow(/no sign-in code arrived/);
    expect(harness.page.fill).toHaveBeenCalledTimes(1);
  });

  it('gives up after exactly the polling cap when no code arrives', async () => {
    const stale = { ID: 'old1', To: EMAIL, Snippet: `Your sign-in code is ${STALE_CODE}.` };
    const harness = setup({ existing: [stale] });

    const error = await failureOf(performEmailCodeLogin(harness.page, harness.input));

    expect(error.message).toBe('Login failed: no sign-in code arrived at the local mailbox within 30 s');
    expect(CODE_POLL_ATTEMPTS * CODE_POLL_INTERVAL_MS).toBe(30_000);
    expect(harness.sleep).toHaveBeenCalledTimes(CODE_POLL_ATTEMPTS);
    // One snapshot of the existing messages before the submit, then one search per attempt.
    expect(harness.mailbox.searches).toBe(1 + CODE_POLL_ATTEMPTS);
    expect(harness.page.fill).toHaveBeenCalledTimes(1);
  });

  it('types nothing into a page that redirected to another origin', async () => {
    const harness = setup({ redirectTo: 'https://sso.example.com/authorize' });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow("left the app's own origin");
    expect(harness.page.fill).not.toHaveBeenCalled();
    expect(harness.page.press).not.toHaveBeenCalled();
  });

  it('refuses a login path off the app origin before reading the mailbox or navigating', async () => {
    const harness = setup();

    await expect(
      performEmailCodeLogin(harness.page, { ...harness.input, path: '//evil.example.com/login' })
    ).rejects.toThrow(/^Refused/);
    expect(harness.mailbox.searches).toBe(0);
    expect(harness.page.navigate).not.toHaveBeenCalled();
  });

  it('keeps the code and the email out of every error message', async () => {
    const harness = setup({
      deliver: { ID: 'new1', To: EMAIL, Snippet: `Your sign-in code is ${CODE}.` },
      fill: async (ref, text) => {
        if (ref === '5') throw new Error(`could not type ${text} for ${EMAIL}`);
        return 'filled';
      },
    });

    const typing = await failureOf(performEmailCodeLogin(harness.page, harness.input));
    expect(typing.message).not.toContain(CODE);
    expect(typing.message).not.toContain(EMAIL);

    const noField = setup({
      codeForm: [],
      deliver: { ID: 'new1', To: EMAIL, Snippet: `Code ${CODE}` },
    });
    const missing = await failureOf(performEmailCodeLogin(noField.page, noField.input));
    expect(missing.message).toBe('Login failed: no code field after submitting the email');
  });

  it('reports a sign-in that stays on the code page', async () => {
    const harness = setup();
    vi.mocked(harness.page.press).mockImplementation(async () => {
      harness.page.submits += 1;
      harness.page.url = `${APP_URL}/login/verify`;
      if (harness.page.submits === 1) {
        harness.mailbox.messages.unshift({ ID: 'new1', To: EMAIL, Snippet: `Code ${CODE}` });
      }
    });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow('still on the login page');
  });

  it('stops polling when the signal aborts', async () => {
    const controller = new AbortController();
    let sleeps = 0;
    const harness = setup({
      signal: controller.signal,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 3) controller.abort();
      },
    });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow(/abort/i);
    expect(harness.sleep).toHaveBeenCalledTimes(3);
    expect(harness.mailbox.searches).toBe(1 + 2);
  });
});
