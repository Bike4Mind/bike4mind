import type { BrowserSnapshot } from '@shared/browserPage';
import type { BrowserPage } from '../tools/types';
import { delay, LOGIN_SETTLE_MS, LOGIN_SNAPSHOT_CHARS, resolveOnAppOrigin, sameOrigin, USER_INPUT_TYPES } from './boot';
import { extractCode, type MailboxClient, type MailboxMessage } from './mailbox';

/** The whole wait for the code, mailbox reads included, in ms, when the brand file sets none. */
export const DEFAULT_CODE_WAIT_MS = 120_000;
/** Wait before each mailbox check, in ms. */
export const CODE_POLL_INTERVAL_MS = 1500;
/** How long the login page may take to show its email field, in ms, when the caller sets none; a dev server compiles the route first. */
export const DEFAULT_PAGE_READY_MS = 90_000;
/** Loads of the login page that may time out while a dev server compiles it, before sign-in gives up. */
export const LOGIN_NAVIGATE_ATTEMPTS = 3;
/** Wait between snapshots while a page is not ready, in ms. */
export const PAGE_POLL_INTERVAL_MS = 1500;
/** How much visible text an error quotes from a page that never showed its field. */
const PAGE_EXCERPT_CHARS = 200;
/** With an empty mailbox, a message counts as new if it arrived no earlier than this before the submit, in ms. */
export const CODE_CLOCK_SKEW_MS = 5000;

const CODE_INPUT_TYPES = new Set(['text', 'number', 'tel']);
const CODE_LABEL = /code|otp|one[-\s]?time|verif|pin|digit|token/i;
const EMAIL_LABEL = /e-?mail/i;

/** The recipient as errors may show it: the variable it came from and the domain, never the whole address. */
function recipientHint(email: string, emailEnv: string | undefined): string {
  const at = email.lastIndexOf('@');
  const masked = at > 0 ? `${email.charAt(0)}***${email.slice(at)}` : 'the address';
  return emailEnv ? `${masked} (from ${emailEnv})` : masked;
}

function noCodeMessage(input: EmailCodeLoginInput, waitMs: number, ambiguous: boolean): string {
  const where = `the mailbox at ${input.mailboxUrl} for ${recipientHint(input.email, input.emailEnv)}`;
  if (ambiguous) {
    return `Login failed: no clear sign-in code arrived in ${where} within ${waitMs / 1000} s; a new message held more than one number of the code length and none next to a word like "code"`;
  }
  return `Login failed: no sign-in code arrived in ${where} within ${waitMs / 1000} s. Check that the app sends mail to that mailbox and that the address has an account.`;
}

export interface EmailCodeLoginInput {
  /** The app's `run.url`; `path` must resolve on its origin. */
  appUrl: string;
  path: string;
  email: string;
  codeLength: number;
  mailbox: MailboxClient;
  /** Where `mailbox` reads from; named in errors only. */
  mailboxUrl: string;
  /** The env var the email came from; named in errors in place of the address. */
  emailEnv?: string;
  /** The whole wait for the code, in ms; DEFAULT_CODE_WAIT_MS when unset. */
  codeWaitMs?: number;
  /** How long each of the email and code fields may take to appear, in ms; DEFAULT_PAGE_READY_MS when unset. */
  pageReadyMs?: number;
  signal: AbortSignal;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** The overall bound on the wait for the code; a timeout signal by default. */
  deadline?: (ms: number) => AbortSignal;
}

type TypeAction = { ref: string; label: string; inputType?: string; maxLength?: number };

type PageAction = BrowserSnapshot['model']['actions'][number];

const CONSENT_DECLINE = /^(decline|reject|refuse|deny|necessary only|only necessary|essential only|only essential)\b/i;

/** A cookie or consent banner's decline button; accepting is never an option. */
export function consentDecline(snapshot: BrowserSnapshot): PageAction | undefined {
  return snapshot.model.actions.find(action => action.kind === 'click' && CONSENT_DECLINE.test(action.label.trim()));
}

function pageExcerpt(snapshot: BrowserSnapshot): string {
  const text = snapshot.text.replace(/\s+/g, ' ').trim();
  if (!text) return 'no visible text';
  return `"${text.slice(0, PAGE_EXCERPT_CHARS)}"`;
}

interface PageWait<T> {
  /** What is awaited, for the timeout message, e.g. "an email field". */
  what: string;
  /** The wanted thing in these inputs, or a falsy value while it is not there yet. */
  find: (inputs: TypeAction[]) => T | null | undefined;
}

/**
 * Polls the login page until `wait.find` matches, declining a consent banner that may be covering
 * it. A page still compiling or rendering is patient work, so the budget is generous; on timeout
 * the error says where the page was and what it showed.
 */
async function waitOnApp<T>(
  page: BrowserPage,
  input: EmailCodeLoginInput,
  loginUrl: string,
  wait: PageWait<T>
): Promise<{ url: string; found: T }> {
  const budgetMs = input.pageReadyMs ?? DEFAULT_PAGE_READY_MS;
  const deadline = (input.deadline ?? AbortSignal.timeout)(budgetMs);
  const bound = AbortSignal.any([input.signal, deadline]);
  for (;;) {
    const snapshot = await page.snapshot(LOGIN_SNAPSHOT_CHARS);
    if (!sameOrigin(snapshot.url, loginUrl)) throw new Error("Login failed: the login page left the app's own origin");
    const inputs = snapshot.model.actions.flatMap(action =>
      action.kind === 'type' && action.element === 'input' ? [action] : []
    );
    const found = wait.find(inputs);
    if (found) return { url: snapshot.url, found };
    const banner = consentDecline(snapshot);
    if (banner) {
      // A banner that vanished between snapshot and click is harmless; the next poll sees the page as it is.
      await page.click(banner.ref).catch(() => undefined);
    }
    if (deadline.aborted) {
      const at = new URL(snapshot.url);
      throw new Error(
        `Login failed: no ${wait.what} on the login page after ${budgetMs / 1000} s; the page at ${at.origin}${at.pathname} showed ${pageExcerpt(snapshot)}`
      );
    }
    await pollPause(input, deadline, bound);
  }
}

/** One poll interval; a deadline cutting it short is the caller's to report, an abort is thrown. */
async function pollPause(input: EmailCodeLoginInput, deadline: AbortSignal, bound: AbortSignal): Promise<void> {
  try {
    await (input.sleep ?? delay)(PAGE_POLL_INTERVAL_MS, bound);
  } catch (error) {
    input.signal.throwIfAborted();
    if (!deadline.aborted) throw error;
  }
  input.signal.throwIfAborted();
}

async function excerptOf(page: BrowserPage): Promise<string> {
  try {
    return pageExcerpt(await page.snapshot(LOGIN_SNAPSHOT_CHARS));
  } catch {
    return 'nothing that could be read';
  }
}

/**
 * Waits for the app to leave the login and code pages once the code is submitted. Network quiet
 * right after the submit says nothing: the verify request may not have started yet, and a dev
 * server compiles its route on first use, so the url is polled instead.
 */
async function waitForLanding(
  page: BrowserPage,
  input: EmailCodeLoginInput,
  signInPaths: ReadonlySet<string>
): Promise<void> {
  const budgetMs = input.pageReadyMs ?? DEFAULT_PAGE_READY_MS;
  const deadline = (input.deadline ?? AbortSignal.timeout)(budgetMs);
  const bound = AbortSignal.any([input.signal, deadline]);
  for (;;) {
    if (!signInPaths.has(pathOf(page.currentUrl()))) return;
    if (deadline.aborted) {
      throw new Error(
        `Login failed: still on the login page ${budgetMs / 1000} s after entering the code; it showed ${await excerptOf(page)}`
      );
    }
    await pollPause(input, deadline, bound);
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '';
  }
}

function isCodeCandidate(input: TypeAction): boolean {
  return CODE_INPUT_TYPES.has(input.inputType ?? 'text') && !EMAIL_LABEL.test(input.label);
}

const BOX_MISMATCH_MESSAGE = "Login failed: the page's code boxes do not match codeLength";

function isDigitBox(input: TypeAction): boolean {
  return input.maxLength === 1 && isCodeCandidate(input);
}

/** Maximal runs of adjacent one-character code inputs, in page order. */
function digitBoxRuns(inputs: readonly TypeAction[]): TypeAction[][] {
  const runs: TypeAction[][] = [];
  let current: TypeAction[] = [];
  for (const input of inputs) {
    if (isDigitBox(input)) {
      current.push(input);
      continue;
    }
    if (current.length > 0) runs.push(current);
    current = [];
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

/**
 * Where the code goes: a run of exactly `codeLength` one-character inputs gets one digit each;
 * one-character inputs in any other count are refused rather than half-filled. Otherwise the whole
 * code goes into one field, a code-labelled one first, else the first non-email text input.
 */
export function codeTargets(inputs: readonly TypeAction[], codeLength: number): TypeAction[] {
  const runs = digitBoxRuns(inputs);
  if (runs.length > 0) {
    const boxes = runs.find(run => run.length === codeLength);
    if (!boxes) throw new Error(BOX_MISMATCH_MESSAGE);
    return boxes;
  }
  const candidates = inputs.filter(isCodeCandidate);
  const field = candidates.find(input => CODE_LABEL.test(input.label)) ?? candidates[0];
  return field ? [field] : [];
}

interface MailboxBaseline {
  known: Set<string>;
  /** Only messages received strictly after this, in ms since the epoch, are read. */
  after: number;
}

function baselineOf(messages: readonly MailboxMessage[], submittedAt: number): MailboxBaseline {
  const newest = messages.reduce<number | null>(
    (latest, message) => (latest === null || message.created > latest ? message.created : latest),
    null
  );
  // Capped at the submit time so a future-dated message already there cannot hide the new one.
  const after = newest === null ? submittedAt - CODE_CLOCK_SKEW_MS : Math.min(newest, submittedAt);
  return { known: new Set(messages.map(message => message.id)), after };
}

interface CodeWait {
  mailbox: MailboxClient;
  email: string;
  codeLength: number;
  baseline: MailboxBaseline;
  signal: AbortSignal;
  deadline: AbortSignal;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Set once a new message held candidates but no clear code; reported only if no code ever arrives. */
  sawAmbiguous: boolean;
  timeoutMessage: (ambiguous: boolean) => string;
}

/** The code in one new message, or null when it has none or could not be read this time. */
async function codeInMessage(wait: CodeWait, message: MailboxMessage, bound: AbortSignal): Promise<string | null> {
  const fromSnippet = extractCode(message.snippet, wait.codeLength);
  if (fromSnippet.kind === 'code' && fromSnippet.nearKeyword) return fromSnippet.code;
  let text: string;
  try {
    text = await wait.mailbox.readText(message.id, bound);
  } catch (error) {
    if (bound.aborted) throw error;
    // An unreadable message is tried again on the next poll rather than failing the sign-in.
    return null;
  }
  wait.baseline.known.add(message.id);
  const found = extractCode(text, wait.codeLength);
  if (found.kind === 'ambiguous') wait.sawAmbiguous = true;
  return found.kind === 'code' ? found.code : null;
}

async function pollForCode(wait: CodeWait, bound: AbortSignal): Promise<string> {
  for (;;) {
    await wait.sleep(CODE_POLL_INTERVAL_MS, bound);
    bound.throwIfAborted();
    const messages = await wait.mailbox.messagesTo(wait.email, bound);
    for (const message of messages) {
      if (wait.baseline.known.has(message.id) || message.created <= wait.baseline.after) continue;
      const code = await codeInMessage(wait, message, bound);
      if (code) return code;
    }
  }
}

/** The code from the first new message to the address that carries one; throws at the deadline or on abort. */
async function waitForCode(wait: CodeWait): Promise<string> {
  const bound = AbortSignal.any([wait.signal, wait.deadline]);
  try {
    return await pollForCode(wait, bound);
  } catch (error) {
    wait.signal.throwIfAborted();
    if (wait.deadline.aborted) throw new Error(wait.timeoutMessage(wait.sawAmbiguous));
    throw error;
  }
}

function onLoginPath(url: string, loginUrl: string): boolean {
  return sameOrigin(url, loginUrl) && new URL(url).pathname === new URL(loginUrl).pathname;
}

function assertOnLoginPath(url: string, loginUrl: string): void {
  if (onLoginPath(url, loginUrl)) return;
  const landed = new URL(url).pathname;
  throw new Error(
    `Login failed: ${new URL(loginUrl).pathname} went to ${landed} instead of showing the sign-in form, so the browser is still signed in to the app`
  );
}

/**
 * Opens the login page signed out. The agent browser keeps sign-ins across runs, and an app holding
 * one (possibly another account's) sends /login on to its home page, where the email would land in
 * whatever text field is there; so the app's site data is cleared first and every run signs in fresh.
 * A page that cannot clear it must at least still be on the login path.
 */
async function openLoginPage(page: BrowserPage, loginUrl: string, signal: AbortSignal): Promise<void> {
  if (page.clearSiteData) await page.clearSiteData(new URL(loginUrl).origin);
  await navigateWhileCompiling(page, loginUrl, signal);
  await page.settle(LOGIN_SETTLE_MS);
  if (!page.clearSiteData && sameOrigin(page.currentUrl(), loginUrl)) assertOnLoginPath(page.currentUrl(), loginUrl);
}

/**
 * A dev server compiles a route on its first request, which can outlast one page load's timeout
 * (BrowserManager's NAVIGATION_TIMEOUT_MS); the compile keeps going, so loading again succeeds.
 * Only that timeout is retried: any other failure means the page is not coming.
 */
async function navigateWhileCompiling(page: BrowserPage, loginUrl: string, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await page.navigate(loginUrl);
      return;
    } catch (error) {
      const timedOut = error instanceof Error && error.message.includes('did not respond within');
      if (!timedOut || attempt >= LOGIN_NAVIGATE_ATTEMPTS || signal.aborted) throw error;
    }
  }
}

function withoutSecrets(error: unknown, secrets: readonly string[]): unknown {
  if (!(error instanceof Error)) return new Error('Login failed');
  const leaks = secrets.filter(secret => secret && error.message.includes(secret));
  if (leaks.length === 0) return error;
  return new Error(leaks.reduce((text, secret) => text.split(secret).join('[redacted]'), error.message));
}

/**
 * Signs in through an app that emails a one-time code: submits the email on the login page, waits
 * for a new message to that address in the local mailbox, and enters the code it carries. Messages
 * already there before the submit are never used. Neither the whole email nor the code reaches a
 * thrown message, a log or `page.evaluate`; both go to the page only through `page.fill`.
 */
export async function performEmailCodeLogin(page: BrowserPage, input: EmailCodeLoginInput): Promise<void> {
  const loginUrl = resolveOnAppOrigin(input.appUrl, input.path);
  const secrets = [input.email];
  try {
    await signInWithCode(page, input, loginUrl, secrets);
  } catch (error) {
    throw withoutSecrets(error, secrets);
  }
}

async function signInWithCode(
  page: BrowserPage,
  input: EmailCodeLoginInput,
  loginUrl: string,
  secrets: string[]
): Promise<void> {
  const { email, mailbox, signal } = input;
  const now = input.now ?? Date.now;
  // A hosted sign-in on another origin must never receive the email or the code.
  const assertOnApp = () => {
    if (!sameOrigin(page.currentUrl(), loginUrl))
      throw new Error("Login failed: the login page left the app's own origin");
  };

  const existing = await mailbox.messagesTo(email, signal);
  signal.throwIfAborted();

  await openLoginPage(page, loginUrl, signal);
  const { found: emailField } = await waitOnApp(page, input, loginUrl, {
    what: 'email field',
    find: inputs => inputs.find(action => USER_INPUT_TYPES.has(action.inputType ?? '')),
  });
  assertOnApp();
  await page.fill(emailField.ref, email);
  const baseline = baselineOf(existing, now());
  await page.press('Enter');
  await page.settle(LOGIN_SETTLE_MS);

  const waitMs = input.codeWaitMs ?? DEFAULT_CODE_WAIT_MS;
  const code = await waitForCode({
    mailbox,
    email,
    codeLength: input.codeLength,
    baseline,
    signal,
    deadline: (input.deadline ?? AbortSignal.timeout)(waitMs),
    sleep: input.sleep ?? delay,
    sawAmbiguous: false,
    timeoutMessage: ambiguous => noCodeMessage(input, waitMs, ambiguous),
  });
  secrets.push(code);

  const codePage = await waitOnApp(page, input, loginUrl, {
    what: 'code field after submitting the email',
    find: inputs => {
      const found = codeTargets(inputs, input.codeLength);
      return found.length > 0 ? found : null;
    },
  });
  const targets = codePage.found;
  const digits = targets.length === 1 ? [code] : [...code];
  for (const [index, target] of targets.entries()) {
    assertOnApp();
    await page.fill(target.ref, digits[index] ?? '');
  }
  await page.press('Enter');
  await page.settle(LOGIN_SETTLE_MS);
  await waitForLanding(page, input, new Set([pathOf(loginUrl), pathOf(codePage.url)]));
}
