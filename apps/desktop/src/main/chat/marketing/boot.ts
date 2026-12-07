import type { ProductBrandFrontmatter } from '@bike4mind/common';
import { isLocalUrl } from '@shared/browserUrl';
import type { MarketingCommandSet } from '@shared/marketing';
import type { BackgroundProcessRegistry } from '../tools/BackgroundProcessRegistry';
import type { BrowserPage } from '../tools/types';

const POLL_INTERVAL_MS = 1000;
/** One probe may not hold the poll longer than this, so a server that accepts and never answers still times out. */
const PROBE_TIMEOUT_MS = 5000;
const TAIL_LINES = 40;
const TAIL_CHARS = 16_000;
export const LOGIN_SNAPSHOT_CHARS = 20_000;
/** How long the submitted sign-in gets to navigate away, in ms. */
export const LOGIN_SETTLE_MS = 15_000;
export const USER_INPUT_TYPES = new Set(['email', 'text']);

/** Runs one approved command to completion in `cwd`; rejects when it fails or `signal` aborts. */
export type RunCommand = (command: string, cwd: string, signal: AbortSignal) => Promise<void>;

export interface BootProductAppInput {
  root: string;
  /** Read for the url, readyPath and timeout only; never for a command. */
  brand: Pick<ProductBrandFrontmatter, 'run'>;
  /** The approved grant's commands: the only command strings this runs. */
  commands: MarketingCommandSet;
  sessionId: string;
  background: Pick<BackgroundProcessRegistry, 'start' | 'kill' | 'tail'>;
  runCommand: RunCommand;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface BootedProductApp {
  processId: string;
  url: string;
}

/**
 * `path` resolved against the app's url, refused unless it stays on that url's origin and the app
 * url is local. The brand schema already restricts both; this holds the line at the point of use.
 */
export function resolveOnAppOrigin(appUrl: string, path: string): string {
  if (!isLocalUrl(appUrl)) throw new Error(`Refused: ${appUrl} is not a local url.`);
  const base = new URL(appUrl);
  const target = new URL(path, base);
  if (target.origin !== base.origin) throw new Error(`Refused: ${path} is not on the app's own origin.`);
  return target.href;
}

export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The HTTP status `url` answers with, or null when nothing answers (refused, reset, timed out, aborted). */
async function probe(fetchImpl: typeof fetch, url: string, signal: AbortSignal): Promise<number | null> {
  try {
    const response = await fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]),
    });
    return response.status;
  } catch {
    // No answer is the expected state while the server is still coming up.
    return null;
  }
}

/** A failed kill must not replace the boot error that caused it, so it is only logged. */
async function killQuietly(
  background: Pick<BackgroundProcessRegistry, 'kill'>,
  processId: string,
  sessionId: string
): Promise<void> {
  try {
    await background.kill(processId, sessionId);
  } catch {
    console.warn(`MARKETING: could not stop the app process ${processId}`);
  }
}

function lastLines(text: string, count: number): string {
  return text.trimEnd().split(/\r?\n/).slice(-count).join('\n');
}

/**
 * Boots a product's dev server for a capture: `install` (if approved) -> `start` in the background
 * -> poll `run.url + readyPath` until it answers 2xx/3xx -> `seed`. Login is the caller's step.
 * Any failure after start kills the process; a timeout reports the last 40 lines of its output.
 */
export async function bootProductApp(input: BootProductAppInput): Promise<BootedProductApp> {
  const { root, brand, commands, sessionId, background, runCommand, signal } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? delay;
  const appUrl = brand.run.url;
  const readyUrl = resolveOnAppOrigin(appUrl, brand.run.readyPath ?? '/');
  signal.throwIfAborted();

  // Something else already on the port would pass the ready check and get seeded and captured.
  if ((await probe(fetchImpl, appUrl, signal)) !== null) {
    throw new Error(
      `Refused: ${appUrl} already answers before the app was started; another app may be using the port.`
    );
  }

  if (commands.install !== undefined) await runCommand(commands.install, root, signal);
  signal.throwIfAborted();

  const started = await background.start({
    sessionId,
    command: commands.start,
    cwd: root,
    roots: [root],
    protectedPaths: [],
    sandboxed: false,
    wakeOnExit: false,
  });
  const processId = started.id;

  const timeoutSec = brand.run.timeoutSec;
  let ready: boolean;
  try {
    ready = await waitUntilReady({ fetchImpl, readyUrl, signal, now, sleep, timeoutSec });
    if (ready) {
      await runCommand(commands.seed, root, signal);
      signal.throwIfAborted();
    }
  } catch (error) {
    await killQuietly(background, processId, sessionId);
    throw error;
  }
  if (!ready) {
    await killQuietly(background, processId, sessionId);
    const tail = lastLines(background.tail(processId, sessionId, TAIL_CHARS) ?? '', TAIL_LINES);
    throw new Error(
      [`The app did not answer at ${readyUrl} within ${timeoutSec} s; it was stopped.`, tail]
        .filter(Boolean)
        .join('\n\n')
    );
  }
  return { processId, url: appUrl };
}

interface ReadyWait {
  fetchImpl: typeof fetch;
  readyUrl: string;
  signal: AbortSignal;
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  timeoutSec: number;
}

/** True once the ready url answers 2xx/3xx, false at the deadline; throws when the signal aborts. */
async function waitUntilReady(wait: ReadyWait): Promise<boolean> {
  const deadline = wait.now() + wait.timeoutSec * 1000;
  for (;;) {
    wait.signal.throwIfAborted();
    const status = await probe(wait.fetchImpl, wait.readyUrl, wait.signal);
    wait.signal.throwIfAborted();
    if (status !== null && status >= 200 && status < 400) return true;
    if (wait.now() >= deadline) return false;
    await wait.sleep(POLL_INTERVAL_MS, wait.signal);
  }
}

export interface FormLoginInput {
  /** The app's `run.url`; `path` must resolve on its origin. */
  appUrl: string;
  path: string;
  user: string;
  password: string;
}

export function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

/**
 * Signs in through the app's own form: the first email/text input and the password input, found
 * by snapshot ref and filled with `page.fill`, whose fixed page script takes the text as a JSON
 * argument. No value reaches `page.evaluate`, a thrown message or a log.
 */
export async function performFormLogin(page: BrowserPage, input: FormLoginInput): Promise<void> {
  const loginUrl = resolveOnAppOrigin(input.appUrl, input.path);
  await page.navigate(loginUrl);
  await page.settle(LOGIN_SETTLE_MS);

  // A redirect to another origin (a hosted sign-in) must never receive the credentials.
  const assertOnApp = () => {
    if (!sameOrigin(page.currentUrl(), loginUrl))
      throw new Error("Login failed: the login page left the app's own origin");
  };
  const snapshot = await page.snapshot(LOGIN_SNAPSHOT_CHARS);
  if (!sameOrigin(snapshot.url, loginUrl)) throw new Error("Login failed: the login page left the app's own origin");
  const inputs = snapshot.model.actions.flatMap(action =>
    action.kind === 'type' && action.element === 'input' ? [action] : []
  );
  const userField = inputs.find(action => USER_INPUT_TYPES.has(action.inputType ?? ''));
  const passwordField = inputs.find(action => action.inputType === 'password');
  if (!userField || !passwordField) throw new Error('Login failed: no sign-in form on the login page');

  assertOnApp();
  await page.fill(userField.ref, input.user);
  assertOnApp();
  await page.fill(passwordField.ref, input.password);
  // The password field has focus after its fill; Enter submits its form.
  await page.press('Enter');
  await page.settle(LOGIN_SETTLE_MS);

  if (new URL(page.currentUrl()).pathname === new URL(loginUrl).pathname) {
    throw new Error('Login failed: still on the login page');
  }
}
