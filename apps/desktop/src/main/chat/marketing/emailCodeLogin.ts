import type { BrowserPage } from '../tools/types';
import { delay, LOGIN_SETTLE_MS, LOGIN_SNAPSHOT_CHARS, resolveOnAppOrigin, sameOrigin, USER_INPUT_TYPES } from './boot';
import { extractCode, type MailboxClient, type MailboxMessage } from './mailbox';

/** The whole wait for the code, mailbox reads included, in ms. */
export const CODE_WAIT_MS = 30_000;
/** Wait before each mailbox check, in ms. */
export const CODE_POLL_INTERVAL_MS = 1500;
/** With an empty mailbox, a message counts as new if it arrived no earlier than this before the submit, in ms. */
export const CODE_CLOCK_SKEW_MS = 5000;

const CODE_INPUT_TYPES = new Set(['text', 'number', 'tel']);
const CODE_LABEL = /code|otp|one[-\s]?time|verif|pin|digit|token/i;
const EMAIL_LABEL = /e-?mail/i;
const NO_CODE_MESSAGE = `Login failed: no sign-in code arrived at the local mailbox within ${CODE_WAIT_MS / 1000} s`;
const AMBIGUOUS_CODE_MESSAGE = `Login failed: no clear sign-in code arrived within ${CODE_WAIT_MS / 1000} s; a new message held more than one number of the code length and none next to a word like "code"`;

export interface EmailCodeLoginInput {
  /** The app's `run.url`; `path` must resolve on its origin. */
  appUrl: string;
  path: string;
  email: string;
  codeLength: number;
  mailbox: MailboxClient;
  signal: AbortSignal;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  /** The overall bound on the wait for the code; a timeout signal by default. */
  deadline?: (ms: number) => AbortSignal;
}

type TypeAction = { ref: string; label: string; inputType?: string; maxLength?: number };

async function inputsOnApp(page: BrowserPage, loginUrl: string): Promise<{ url: string; inputs: TypeAction[] }> {
  const snapshot = await page.snapshot(LOGIN_SNAPSHOT_CHARS);
  if (!sameOrigin(snapshot.url, loginUrl)) throw new Error("Login failed: the login page left the app's own origin");
  const inputs = snapshot.model.actions.flatMap(action =>
    action.kind === 'type' && action.element === 'input' ? [action] : []
  );
  return { url: snapshot.url, inputs };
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
    if (wait.deadline.aborted) throw new Error(wait.sawAmbiguous ? AMBIGUOUS_CODE_MESSAGE : NO_CODE_MESSAGE);
    throw error;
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
 * already there before the submit are never used. Neither the email nor the code reaches a thrown
 * message, a log or `page.evaluate`; both go to the page only through `page.fill`.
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

  await page.navigate(loginUrl);
  await page.settle(LOGIN_SETTLE_MS);
  const emailPage = await inputsOnApp(page, loginUrl);
  const emailField = emailPage.inputs.find(action => USER_INPUT_TYPES.has(action.inputType ?? ''));
  if (!emailField) throw new Error('Login failed: no email field on the login page');
  assertOnApp();
  await page.fill(emailField.ref, email);
  const baseline = baselineOf(existing, now());
  await page.press('Enter');
  await page.settle(LOGIN_SETTLE_MS);

  const code = await waitForCode({
    mailbox,
    email,
    codeLength: input.codeLength,
    baseline,
    signal,
    deadline: (input.deadline ?? AbortSignal.timeout)(CODE_WAIT_MS),
    sleep: input.sleep ?? delay,
    sawAmbiguous: false,
  });
  secrets.push(code);

  const codePage = await inputsOnApp(page, loginUrl);
  const targets = codeTargets(codePage.inputs, input.codeLength);
  if (targets.length === 0) throw new Error('Login failed: no code field after submitting the email');
  const digits = targets.length === 1 ? [code] : [...code];
  for (const [index, target] of targets.entries()) {
    assertOnApp();
    await page.fill(target.ref, digits[index] ?? '');
  }
  await page.press('Enter');
  await page.settle(LOGIN_SETTLE_MS);

  const landed = new URL(page.currentUrl()).pathname;
  if (landed === new URL(loginUrl).pathname || landed === new URL(codePage.url).pathname) {
    throw new Error('Login failed: still on the login page');
  }
}
