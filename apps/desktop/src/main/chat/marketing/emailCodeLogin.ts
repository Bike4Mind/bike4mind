import type { BrowserPage } from '../tools/types';
import { delay, LOGIN_SETTLE_MS, LOGIN_SNAPSHOT_CHARS, resolveOnAppOrigin, sameOrigin, USER_INPUT_TYPES } from './boot';
import { extractCode, type MailboxClient } from './mailbox';

/** How many times the mailbox is checked for the code, one interval apart. */
export const CODE_POLL_ATTEMPTS = 20;
/** Wait before each mailbox check, in ms. */
export const CODE_POLL_INTERVAL_MS = 1500;
const CODE_WAIT_SECONDS = (CODE_POLL_ATTEMPTS * CODE_POLL_INTERVAL_MS) / 1000;

const CODE_INPUT_TYPES = new Set(['text', 'number', 'tel']);
const CODE_LABEL = /code|otp|one[-\s]?time|verif|pin|digit|token/i;
const EMAIL_LABEL = /e-?mail/i;

export interface EmailCodeLoginInput {
  /** The app's `run.url`; `path` must resolve on its origin. */
  appUrl: string;
  path: string;
  email: string;
  codeLength: number;
  mailbox: MailboxClient;
  signal: AbortSignal;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

type TypeAction = { ref: string; label: string; inputType?: string };

async function inputsOnApp(page: BrowserPage, loginUrl: string): Promise<{ url: string; inputs: TypeAction[] }> {
  const snapshot = await page.snapshot(LOGIN_SNAPSHOT_CHARS);
  if (!sameOrigin(snapshot.url, loginUrl)) throw new Error("Login failed: the login page left the app's own origin");
  const inputs = snapshot.model.actions.flatMap(action =>
    action.kind === 'type' && action.element === 'input' ? [action] : []
  );
  return { url: snapshot.url, inputs };
}

/** A field labelled as a code wins; otherwise the first text/number/tel input that is not the email field. */
function findCodeField(inputs: readonly TypeAction[]): TypeAction | undefined {
  const candidates = inputs.filter(
    input => CODE_INPUT_TYPES.has(input.inputType ?? 'text') && !EMAIL_LABEL.test(input.label)
  );
  return candidates.find(input => CODE_LABEL.test(input.label)) ?? candidates[0];
}

interface CodeWait {
  mailbox: MailboxClient;
  email: string;
  codeLength: number;
  /** Messages already seen; a message in here is never read for a code. */
  known: Set<string>;
  signal: AbortSignal;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** The code from the first new message to the address that carries one; throws at the cap or on abort. */
async function waitForCode(wait: CodeWait): Promise<string> {
  for (let attempt = 0; attempt < CODE_POLL_ATTEMPTS; attempt++) {
    await wait.sleep(CODE_POLL_INTERVAL_MS, wait.signal);
    wait.signal.throwIfAborted();
    for (const message of await wait.mailbox.messagesTo(wait.email, wait.signal)) {
      if (wait.known.has(message.id)) continue;
      wait.known.add(message.id);
      const code =
        extractCode(message.snippet, wait.codeLength) ??
        extractCode(await wait.mailbox.readText(message.id, wait.signal), wait.codeLength);
      if (code) return code;
    }
  }
  throw new Error(`Login failed: no sign-in code arrived at the local mailbox within ${CODE_WAIT_SECONDS} s`);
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
  // A hosted sign-in on another origin must never receive the email or the code.
  const assertOnApp = () => {
    if (!sameOrigin(page.currentUrl(), loginUrl))
      throw new Error("Login failed: the login page left the app's own origin");
  };

  const known = new Set((await mailbox.messagesTo(email, signal)).map(message => message.id));
  signal.throwIfAborted();

  await page.navigate(loginUrl);
  await page.settle(LOGIN_SETTLE_MS);
  const emailPage = await inputsOnApp(page, loginUrl);
  const emailField = emailPage.inputs.find(action => USER_INPUT_TYPES.has(action.inputType ?? ''));
  if (!emailField) throw new Error('Login failed: no email field on the login page');
  assertOnApp();
  await page.fill(emailField.ref, email);
  await page.press('Enter');
  await page.settle(LOGIN_SETTLE_MS);

  const code = await waitForCode({
    mailbox,
    email,
    codeLength: input.codeLength,
    known,
    signal,
    sleep: input.sleep ?? delay,
  });
  secrets.push(code);

  const codePage = await inputsOnApp(page, loginUrl);
  const codeField = findCodeField(codePage.inputs);
  if (!codeField) throw new Error('Login failed: no code field after submitting the email');
  assertOnApp();
  // One box per digit: the whole code goes into the first box, which such widgets spread across the rest.
  await page.fill(codeField.ref, code);
  await page.press('Enter');
  await page.settle(LOGIN_SETTLE_MS);

  const landed = new URL(page.currentUrl()).pathname;
  if (landed === new URL(loginUrl).pathname || landed === new URL(codePage.url).pathname) {
    throw new Error('Login failed: still on the login page');
  }
}
