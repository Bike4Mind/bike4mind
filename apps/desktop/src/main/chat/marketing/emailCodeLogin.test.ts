import { describe, expect, it, vi } from 'vitest';
import type { BrowserPage } from '../tools/types';
import {
  CODE_CLOCK_SKEW_MS,
  CODE_POLL_INTERVAL_MS,
  DEFAULT_CODE_WAIT_MS,
  LOGIN_NAVIGATE_ATTEMPTS,
  PAGE_POLL_INTERVAL_MS,
  performEmailCodeLogin,
  type EmailCodeLoginInput,
} from './emailCodeLogin';
import { createMailpitClient } from './mailbox';

const APP_URL = 'http://localhost:4100';
const MAILBOX_URL = 'http://localhost:8025';
const EMAIL = 'demo@acme-notes.test';
const STALE_CODE = '111111';
const CODE = '246810';
const START = Date.parse('2026-12-07T10:00:00.000Z');

type Message = { ID: string; To: string; Snippet: string; Body?: string; Created: number };

interface Mailbox {
  messages: Message[];
  searches: number;
  rawReads: number;
  /** How many raw reads of an id fail with HTTP 500 before one succeeds. */
  rawFailures: Map<string, number>;
  /** A raw read of this id runs past the deadline and only ends when its request is aborted. */
  hangingRead?: string;
}

/** A fake clock: `sleep` advances it, and a deadline aborts once it passes. */
function fakeClock() {
  let now = START;
  const deadlines: Array<{ at: number; controller: AbortController }> = [];
  const advance = (ms: number) => {
    now += ms;
    for (const deadline of deadlines) if (now >= deadline.at) deadline.controller.abort();
  };
  return {
    now: () => now,
    advance,
    deadline: (ms: number) => {
      const controller = new AbortController();
      deadlines.push({ at: now + ms, controller });
      return controller.signal;
    },
  };
}

/**
 * A fake Mailpit over `fetch`, modelling what the client relies on: search's `to:` is a
 * case-insensitive substring match on To, results are newest first and cut to `limit`.
 */
function fakeMailpit(mailbox: Mailbox, clock: ReturnType<typeof fakeClock>): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/v1/search') {
      mailbox.searches += 1;
      const needle = /^to:"(.*)"$/.exec(url.searchParams.get('query') ?? '')?.[1]?.toLowerCase() ?? '';
      const limit = Number(url.searchParams.get('limit'));
      const messages = mailbox.messages
        .filter(message => message.To.toLowerCase().includes(needle))
        .sort((left, right) => right.Created - left.Created)
        .slice(0, limit)
        .map(message => ({
          ID: message.ID,
          Created: new Date(message.Created).toISOString(),
          To: [{ Name: '', Address: message.To }],
          Snippet: message.Snippet,
        }));
      return new Response(JSON.stringify({ total: messages.length, messages }));
    }
    const id = /^\/api\/v1\/message\/([^/]+)\/raw$/.exec(url.pathname)?.[1] ?? '';
    mailbox.rawReads += 1;
    if (id === mailbox.hangingRead) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        clock.advance(DEFAULT_CODE_WAIT_MS);
      });
    }
    const failures = mailbox.rawFailures.get(id) ?? 0;
    if (failures > 0) {
      mailbox.rawFailures.set(id, failures - 1);
      return new Response('busy', { status: 500 });
    }
    const message = mailbox.messages.find(entry => entry.ID === id);
    if (!message) return new Response('not found', { status: 404 });
    return new Response(`Content-Type: text/plain\r\n\r\n${message.Body ?? message.Snippet}`);
  }) as typeof fetch;
}

type CodePage = BrowserPage & {
  url: string;
  submits: number;
  signedIn: boolean;
  bannerOpen: boolean;
  snapshots: number;
};
type TypeInput = {
  ref: string;
  kind: 'type';
  element: 'input';
  label: string;
  inputType: string;
  maxLength?: number;
};

const EMAIL_FORM = [
  { ref: '1', kind: 'click' as const, element: 'a', label: 'Home' },
  { ref: '2', kind: 'type' as const, element: 'input' as const, label: 'Email', inputType: 'email' },
];
const CODE_FORM: TypeInput[] = [
  { ref: '4', kind: 'type', element: 'input', label: 'Search', inputType: 'text' },
  { ref: '5', kind: 'type', element: 'input', label: 'One-time code', inputType: 'tel' },
];

interface PageOptions {
  redirectTo?: string;
  /** Same-origin path a still-signed-in app sends /login to, until clearSiteData is called. */
  signedInRedirect?: string;
  /** Leave clearSiteData off the page, as a BrowserPage without it would. */
  noClearSiteData?: boolean;
  onEmailSubmit?: () => void;
  codeForm?: TypeInput[];
  /** Snapshots of the login page that show a blank page before the email form renders. */
  blankSnapshots?: number;
  /** A consent banner covers the form until its decline button is clicked. */
  consentBanner?: boolean;
  /** Snapshots after the email submit that show no code field yet. */
  blankCodeSnapshots?: number;
  fill?: (ref: string, text: string) => Promise<string>;
}

function codePage(options: PageOptions = {}): CodePage {
  const page: CodePage = {
    url: '',
    submits: 0,
    signedIn: options.signedInRedirect !== undefined,
    bannerOpen: options.consentBanner ?? false,
    snapshots: 0,
    currentUrl: () => page.url,
    frameUrls: () => [page.url],
    navigate: vi.fn(async (url: string) => {
      page.url = options.redirectTo ?? (page.signedIn ? `${APP_URL}${options.signedInRedirect}` : url);
      return { url: page.url, title: 'Sign in', status: 200 };
    }),
    stop: vi.fn(),
    back: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => {
      page.snapshots += 1;
      const loginPhase = page.submits === 0;
      const blank = loginPhase
        ? page.snapshots <= (options.blankSnapshots ?? 0) || page.bannerOpen
        : page.snapshots <= (options.blankCodeSnapshots ?? 0);
      const form = loginPhase ? EMAIL_FORM : (options.codeForm ?? CODE_FORM);
      const banner = page.bannerOpen
        ? [
            { ref: '8', kind: 'click' as const, element: 'button', label: 'Accept all' },
            { ref: '9', kind: 'click' as const, element: 'button', label: 'Decline' },
          ]
        : [];
      return {
        url: page.url,
        title: 'Sign in',
        text: blank ? 'Compiling /login ...' : '',
        truncated: false,
        model: {
          url: page.url,
          title: 'Sign in',
          capturedAt: '2026-12-07T00:00:00.000Z',
          blocks: [],
          actions: blank ? banner : form,
          claims: [],
          truncated: false,
        },
      };
    }),
    click: vi.fn(async (ref: string) => {
      if (ref === '9') page.bannerOpen = false;
      return '';
    }),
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
  if (!options.noClearSiteData) {
    page.clearSiteData = vi.fn(async () => {
      page.signedIn = false;
    });
  }
  return page;
}

interface SetupOptions extends PageOptions {
  existing?: Message[];
  /** Arrives in the mailbox, 1 s after the clock's time, when the email form is submitted. */
  deliver?: Omit<Message, 'Created'> & { Created?: number };
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  mailbox?: Partial<Mailbox>;
}

function setup(options: SetupOptions = {}) {
  const clock = fakeClock();
  const mailbox: Mailbox = {
    messages: [...(options.existing ?? [])],
    searches: 0,
    rawReads: 0,
    rawFailures: new Map(),
    ...options.mailbox,
  };
  const { deliver } = options;
  const page = codePage({
    ...options,
    onEmailSubmit: deliver
      ? () => mailbox.messages.push({ ...deliver, Created: deliver.Created ?? clock.now() + 1000 })
      : options.onEmailSubmit,
  });
  const sleep = vi.fn(
    options.sleep ??
      (async (ms: number) => {
        clock.advance(ms);
      })
  );
  const input: EmailCodeLoginInput = {
    appUrl: APP_URL,
    path: '/login',
    email: EMAIL,
    codeLength: 6,
    mailbox: createMailpitClient(MAILBOX_URL, { fetchImpl: fakeMailpit(mailbox, clock) }),
    mailboxUrl: MAILBOX_URL,
    emailEnv: 'DEMO_EMAIL',
    signal: options.signal ?? new AbortController().signal,
    sleep,
    now: clock.now,
    deadline: clock.deadline,
  };
  return { mailbox, page, sleep, input, clock };
}

const codeMail = (overrides: Partial<Message> = {}) => ({
  ID: 'new1',
  To: EMAIL,
  Snippet: `Your sign-in code is ${CODE}.`,
  ...overrides,
});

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
    const harness = setup({ deliver: codeMail() });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.navigate).toHaveBeenCalledWith(`${APP_URL}/login`);
    expect(harness.page.fill).toHaveBeenNthCalledWith(1, '2', EMAIL);
    // No input reports maxlength 1, so the whole code goes into the code-labelled field.
    expect(harness.page.fill).toHaveBeenNthCalledWith(2, '5', CODE);
    expect(harness.page.press).toHaveBeenCalledTimes(2);
    expect(harness.sleep).toHaveBeenCalledWith(CODE_POLL_INTERVAL_MS, expect.any(AbortSignal));
    const outsideFill = JSON.stringify([
      vi.mocked(harness.page.navigate).mock.calls,
      vi.mocked(harness.page.evaluate).mock.calls,
      vi.mocked(harness.page.press).mock.calls,
    ]);
    expect(outsideFill).not.toContain(EMAIL);
    expect(outsideFill).not.toContain(CODE);
  });

  it('fills one digit per box when the app shows one single-character input per digit', async () => {
    const boxes: TypeInput[] = [...CODE].map((_digit, index) => ({
      ref: String(10 + index),
      kind: 'type',
      element: 'input',
      label: `Digit ${index + 1}`,
      inputType: 'text',
      maxLength: 1,
    }));
    const harness = setup({ deliver: codeMail(), codeForm: boxes });

    await performEmailCodeLogin(harness.page, harness.input);

    const digitFills = vi.mocked(harness.page.fill).mock.calls.slice(1);
    expect(digitFills).toEqual([...CODE].map((digit, index) => [String(10 + index), digit]));
  });

  it('never uses a code from a message that was already in the mailbox before the submit', async () => {
    const stale = { ID: 'old1', To: EMAIL, Snippet: `Your sign-in code is ${STALE_CODE}.`, Created: START - 60_000 };
    const harness = setup({ existing: [stale], deliver: codeMail() });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
    expect(harness.page.fill).not.toHaveBeenCalledWith(expect.anything(), STALE_CODE);
  });

  it('ignores a new id received no later than the newest message seen before the submit', async () => {
    const stale = { ID: 'old1', To: EMAIL, Snippet: 'Welcome', Created: START - 10_000 };
    const harness = setup({ existing: [stale], deliver: codeMail({ Created: START - 10_000 }) });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow(/no sign-in code arrived/);
  });

  it('with an empty mailbox, ignores a message received before the submit minus the clock skew', async () => {
    const harness = setup({ deliver: codeMail({ Created: START - CODE_CLOCK_SKEW_MS - 1 }) });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow(/no sign-in code arrived/);
  });

  it('finds the new message past a mailbox of more messages than one search returns', async () => {
    const existing = Array.from({ length: 60 }, (_unused, index) => ({
      ID: `old${index}`,
      To: EMAIL,
      Snippet: `Your sign-in code is ${STALE_CODE}.`,
      Created: START - (index + 1) * 1000,
    }));
    const harness = setup({ existing, deliver: codeMail() });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
  });

  it('ignores a new message to an address that only contains the demo address', async () => {
    const harness = setup({ deliver: codeMail({ To: `team-${EMAIL}` }) });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow(/no sign-in code arrived/);
    expect(harness.page.fill).toHaveBeenCalledTimes(1);
  });

  it('gives up at the overall deadline when no code arrives', async () => {
    const harness = setup();

    const error = await failureOf(performEmailCodeLogin(harness.page, harness.input));

    expect(error.message).toBe(
      `Login failed: no sign-in code arrived in the mailbox at ${MAILBOX_URL} for d***@acme-notes.test (from DEMO_EMAIL) within 120 s. Check that the app sends mail to that mailbox and that the address has an account.`
    );
    expect(error.message).not.toContain(EMAIL);
    const polls = DEFAULT_CODE_WAIT_MS / CODE_POLL_INTERVAL_MS;
    expect(harness.sleep).toHaveBeenCalledTimes(polls);
    // One search before the submit, then one per poll; the poll that reaches the deadline does not search.
    expect(harness.mailbox.searches).toBe(1 + polls - 1);
    expect(harness.page.fill).toHaveBeenCalledTimes(1);
  });

  it('waits as long as the brand file sets', async () => {
    const harness = setup();

    const error = await failureOf(performEmailCodeLogin(harness.page, { ...harness.input, codeWaitMs: 300_000 }));

    expect(error.message).toContain('within 300 s');
    expect(harness.sleep).toHaveBeenCalledTimes(300_000 / CODE_POLL_INTERVAL_MS);
  });

  it('signs out a browser still signed in to the app before opening the login page', async () => {
    const harness = setup({ signedInRedirect: '/new', deliver: codeMail() });

    await performEmailCodeLogin(harness.page, harness.input);

    const { clearSiteData } = harness.page;
    if (!clearSiteData) throw new Error('the fake page clears site data');
    expect(clearSiteData).toHaveBeenCalledWith(APP_URL);
    expect(vi.mocked(clearSiteData).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(harness.page.navigate).mock.invocationCallOrder[0] ?? 0
    );
    expect(harness.page.navigate).toHaveBeenCalledTimes(1);
    expect(harness.page.fill).toHaveBeenNthCalledWith(1, '2', EMAIL);
    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
  });

  it('loads the login page again when the first load times out while the dev server compiles it', async () => {
    const harness = setup({ deliver: codeMail() });
    vi.mocked(harness.page.navigate).mockRejectedValueOnce(
      new Error(`${APP_URL}/login did not respond within 30 s, so loading was stopped.`)
    );

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.navigate).toHaveBeenCalledTimes(2);
    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
  });

  it('gives up after the last timed-out load of the login page', async () => {
    const harness = setup({ deliver: codeMail() });
    const timeout = new Error(`${APP_URL}/login did not respond within 30 s, so loading was stopped.`);
    vi.mocked(harness.page.navigate).mockRejectedValue(timeout);

    const error = await failureOf(performEmailCodeLogin(harness.page, harness.input));

    expect(error.message).toContain('did not respond within 30 s');
    expect(harness.page.navigate).toHaveBeenCalledTimes(LOGIN_NAVIGATE_ATTEMPTS);
    expect(harness.page.fill).not.toHaveBeenCalled();
  });

  it('does not retry a login page that failed to load for another reason', async () => {
    const harness = setup({ deliver: codeMail() });
    vi.mocked(harness.page.navigate).mockRejectedValue(new Error('ERR_CONNECTION_REFUSED'));

    await failureOf(performEmailCodeLogin(harness.page, harness.input));

    expect(harness.page.navigate).toHaveBeenCalledTimes(1);
  });

  it('types nothing when the login page sends a signed-in browser on and it cannot sign out', async () => {
    const harness = setup({ signedInRedirect: '/new', noClearSiteData: true });

    const error = await failureOf(performEmailCodeLogin(harness.page, harness.input));

    expect(error.message).toBe(
      'Login failed: /login went to /new instead of showing the sign-in form, so the browser is still signed in to the app'
    );
    expect(harness.page.fill).not.toHaveBeenCalled();
    expect(harness.page.press).not.toHaveBeenCalled();
    expect(harness.mailbox.searches).toBe(1);
  });

  it('reads an 8-digit code into one field', async () => {
    const harness = setup({
      deliver: codeMail({ Snippet: 'Your sign-in code', Body: '<h2>Your sign-in code</h2> 13572468' }),
    });

    await performEmailCodeLogin(harness.page, { ...harness.input, codeLength: 8 });

    expect(harness.page.fill).toHaveBeenLastCalledWith('5', '13572468');
  });

  it('bounds a slow message read by the same deadline', async () => {
    const harness = setup({
      deliver: codeMail({ Snippet: 'Hello', Body: `Your code is ${CODE}` }),
      mailbox: { hangingRead: 'new1' },
    });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow(/no sign-in code arrived/);
    expect(harness.mailbox.rawReads).toBe(1);
  });

  it('skips a message whose source fails to load and reads it again on the next poll', async () => {
    const harness = setup({
      deliver: codeMail({ Snippet: 'Hello', Body: `Your code is ${CODE}` }),
      mailbox: { rawFailures: new Map([['new1', 1]]) },
    });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.mailbox.rawReads).toBe(2);
    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
  });

  it('keeps polling past an ambiguous message and signs in with the real code mail', async () => {
    const harness = setup({ deliver: codeMail() });
    harness.mailbox.messages.push({
      ID: 'welcome1',
      To: EMAIL,
      Snippet: 'Welcome',
      Body: 'Ref 123456 and 654321',
      Created: START + 2000,
    });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
  });

  it('does not let a future-dated message already in the mailbox hide the new one', async () => {
    const future = { ID: 'old1', To: EMAIL, Snippet: 'Scheduled', Created: START + 3_600_000 };
    const harness = setup({ existing: [future], deliver: codeMail() });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.fill).toHaveBeenLastCalledWith('5', CODE);
  });

  it.each([
    [6, 4],
    [4, 6],
  ])('refuses %i one-character boxes for a code of length %i without typing the code', async (boxCount, length) => {
    const boxes: TypeInput[] = Array.from({ length: boxCount }, (_unused, index) => ({
      ref: String(10 + index),
      kind: 'type',
      element: 'input',
      label: `Digit ${index + 1}`,
      inputType: 'text',
      maxLength: 1,
    }));
    const code = CODE.slice(0, length).padEnd(length, '9');
    const harness = setup({ deliver: codeMail({ Snippet: `Your sign-in code is ${code}.` }), codeForm: boxes });

    const error = await failureOf(performEmailCodeLogin(harness.page, { ...harness.input, codeLength: length }));

    expect(error.message).toBe("Login failed: the page's code boxes do not match codeLength");
    expect(error.message).not.toContain(code);
    expect(harness.page.fill).toHaveBeenCalledTimes(1);
  });

  it('refuses to guess when the message holds several candidate codes and no keyword', async () => {
    const harness = setup({ deliver: codeMail({ Snippet: 'Hello', Body: 'Ref 123456 and 654321' }) });

    const error = await failureOf(performEmailCodeLogin(harness.page, harness.input));

    expect(error.message).toMatch(/more than one number/);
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
      deliver: codeMail(),
      fill: async (ref, text) => {
        if (ref === '5') throw new Error(`could not type ${text} for ${EMAIL}`);
        return 'filled';
      },
    });

    const typing = await failureOf(performEmailCodeLogin(harness.page, harness.input));
    expect(typing.message).not.toContain(CODE);
    expect(typing.message).not.toContain(EMAIL);

    const noField = setup({ codeForm: [], deliver: codeMail() });
    const missing = await failureOf(performEmailCodeLogin(noField.page, noField.input));
    expect(missing.message).toMatch(/^Login failed: no code field after submitting the email on the login page after /);
  });

  it('waits for an email field that renders only after the dev server compiled the page', async () => {
    const harness = setup({ deliver: codeMail(), blankSnapshots: 4 });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.snapshot).toHaveBeenCalledTimes(6);
    expect(harness.sleep).toHaveBeenCalledWith(PAGE_POLL_INTERVAL_MS, expect.any(AbortSignal));
    expect(harness.page.fill).toHaveBeenNthCalledWith(1, '2', EMAIL);
  });

  it('declines a consent banner covering the form and never accepts it', async () => {
    const harness = setup({ deliver: codeMail(), consentBanner: true });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.click).toHaveBeenCalledTimes(1);
    expect(harness.page.click).toHaveBeenCalledWith('9');
    expect(harness.page.fill).toHaveBeenNthCalledWith(1, '2', EMAIL);
  });

  it('says where the page was and what it showed when the email field never appears', async () => {
    const harness = setup({ blankSnapshots: 1000 });

    const failure = await failureOf(performEmailCodeLogin(harness.page, { ...harness.input, pageReadyMs: 10_000 }));

    expect(failure.message).toBe(
      'Login failed: no email field on the login page after 10 s; the page at http://localhost:4100/login showed "Compiling /login ..."'
    );
    expect(harness.mailbox.searches).toBe(1);
  });

  it('waits for a code field that renders late', async () => {
    const harness = setup({ deliver: codeMail(), blankCodeSnapshots: 5 });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(harness.page.fill).toHaveBeenNthCalledWith(2, '5', CODE);
  });

  it('reports a sign-in that stays on the code page', async () => {
    const harness = setup();
    vi.mocked(harness.page.press).mockImplementation(async () => {
      harness.page.submits += 1;
      harness.page.url = `${APP_URL}/login/verify`;
      if (harness.page.submits === 1) harness.mailbox.messages.push({ ...codeMail(), Created: START + 1000 });
    });

    await expect(performEmailCodeLogin(harness.page, harness.input)).rejects.toThrow('still on the login page');
  });

  it('waits for an app that leaves the code page only after its verify request answers', async () => {
    let pollsAfterCode = 0;
    const harness = setup({
      deliver: codeMail(),
      sleep: async ms => {
        harness.clock.advance(ms);
        if (harness.page.submits < 2) return;
        pollsAfterCode += 1;
        if (pollsAfterCode === 4) harness.page.url = `${APP_URL}/notes`;
      },
    });
    vi.mocked(harness.page.press).mockImplementation(async () => {
      harness.page.submits += 1;
      harness.page.url = `${APP_URL}/login/verify`;
      if (harness.page.submits === 1)
        harness.mailbox.messages.push({ ...codeMail(), Created: harness.clock.now() + 1000 });
    });

    await performEmailCodeLogin(harness.page, harness.input);

    expect(pollsAfterCode).toBe(4);
    expect(harness.sleep).toHaveBeenLastCalledWith(PAGE_POLL_INTERVAL_MS, expect.any(AbortSignal));
  });

  it('says what the page showed when it never leaves the code page', async () => {
    const harness = setup();
    vi.mocked(harness.page.press).mockImplementation(async () => {
      harness.page.submits += 1;
      harness.page.url = `${APP_URL}/login/verify`;
      if (harness.page.submits === 1) harness.mailbox.messages.push({ ...codeMail(), Created: START + 1000 });
    });
    vi.mocked(harness.page.snapshot).mockImplementation(async () => ({
      url: harness.page.url,
      title: 'Sign in',
      text: `Invalid code for ${EMAIL}`,
      truncated: false,
      model: {
        url: harness.page.url,
        title: 'Sign in',
        capturedAt: '2026-12-07T00:00:00.000Z',
        blocks: [],
        actions: CODE_FORM,
        claims: [],
        truncated: false,
      },
    }));

    const error = await failureOf(performEmailCodeLogin(harness.page, harness.input));

    expect(error.message).toMatch(/still on the login page 90 s after entering the code; it showed "Invalid code for/);
    expect(error.message).not.toContain(EMAIL);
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
