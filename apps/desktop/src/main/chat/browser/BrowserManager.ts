import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BrowserWindow,
  nativeImage,
  WebContentsView,
  session as electronSession,
  type BaseWindow,
  type NativeImage,
  type Session,
  type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { paneDocument } from '@shared/artifactPaneDocument';
import {
  DEFAULT_COOKIE_RETENTION,
  isCookieRetention,
  type BrowserCookieState,
  type CookieRetention,
} from '@shared/browserCookies';
import { browserSnapshotSchema, type BrowserSnapshot } from '@shared/browserPage';
import type { ChatArtifact, ChatMedia } from '@shared/chat';
import { browserTabShortcut, MAX_BROWSER_TABS, type BrowserTabShortcut } from '@shared/browserTabs';
import { normalizeUrl } from '@shared/browserUrl';
import type {
  BrowserGoAction,
  BrowserPaneBounds,
  BrowserPaneState,
  BrowserTabAction,
  BrowserTabSummary,
} from '@shared/ipc';
import { privateFile } from '../../privateFile';
import { markAgentBrowserWindow } from '../../windows';
import { ArtifactViewRegistry, serveArtifactView } from '../artifacts/artifactViews';
import { ARTIFACT_SCHEME } from '../artifacts/sandboxProtocol';
import type { BrowserContext, BrowserPage, BrowserProvider, BrowserTabInfo } from '../tools/types';
import { CookieImporter } from './cookies/CookieImporter';
import { hardenSession } from './hardenedSession';
import {
  CLICK_REF,
  FILE_INPUT_REF,
  FILL_REF,
  pageCall,
  SCROLL_PAGE,
  SNAPSHOT_PAGE,
  type ElementOutcome,
  type ScrollTarget,
} from './pageScripts';

const SHARED_PARTITION = 'persist:b4m-agent-browser';
const TEMPORARY_PARTITION = 'b4m-agent-browser-until-quit';
const perSessionPartition = (sessionId: string): string =>
  `persist:b4m-agent-browser-session-${createHash('sha256').update(sessionId).digest('hex')}`;

function readCookieRetention(path: string): CookieRetention {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (isCookieRetention(value)) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('BROWSER: could not load cookie retention', error);
    }
  }
  return DEFAULT_COOKIE_RETENTION;
}
const VIEWPORT = { width: 1280, height: 800 };
const NAVIGATION_TIMEOUT_MS = 30_000;
/** How long a page script (snapshot, click, fill, evaluate) may take before the load holding it is stopped. */
const SCRIPT_TIMEOUT_MS = 15_000;
/** A user's own `browser_evaluate` may await real work, such as an API call, so it gets longer. */
const EVALUATE_TIMEOUT_MS = 30_000;
/** How long a script held by a load gets to run once that load is stopped. Measured at under 10ms. */
const STOP_RELEASE_MS = 2_000;
const CAPTURE_TIMEOUT_MS = 15_000;
const CAPTURE_FAILED =
  'Could not capture a screenshot of this page. browser_snapshot still reads its text and elements; ' +
  "if a picture is needed, ask the user to open this conversation's browser pane, then try browser_screenshot again.";
/** A freeze-frame later than this is drawn after the hide it was for has usually ended. */
const STILL_TIMEOUT_MS = 1_000;
const STILL_JPEG_QUALITY = 80;
/** Network idle has to hold this long to count; a SPA fires its next request right after load. */
const QUIET_MS = 400;
const MAX_BUFFERED_EVENTS = 200;
const MAX_HOPS = 20;
/**
 * How long after an agent step a popup still counts as the agent's. Synthetic key events are
 * delivered asynchronously, so the popup a pressed Enter causes can arrive after press() returned.
 */
const AGENT_POPUP_GRACE_MS = 1_000;

type ConsoleArgs = [unknown, ...unknown[]];

/** The url bar's half of the pane state: one tab's. The manager adds the strip. */
type TabBarState = Omit<BrowserPaneState, 'tabs' | 'activeTabId'>;

export interface TabHooks {
  onClosed: () => void;
  onChanged: () => void;
  onSnapshot: (snapshot: BrowserSnapshot) => void;
  /** A popup or `target=_blank` asked for `url`. `fromAgent` when one of the agent's own steps caused it. */
  onWindowOpen: (url: string, fromAgent: boolean, background: boolean) => void;
  onShortcut: (shortcut: BrowserTabShortcut) => void;
}

const TIMED_OUT = Symbol('timed out');

/** `work`, or TIMED_OUT once `ms` pass first. `work` keeps running; nothing stops it here. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof TIMED_OUT>(resolve => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const seconds = (ms: number) => `${Math.round(ms / 1000)} seconds`;

/** The address a main-frame, cross-document navigation event is for. Electron 44 passes details; older builds positional args. */
function mainFrameNavigation(event: unknown, args: unknown[]): string | undefined {
  const details = (event ?? {}) as { url?: unknown; isMainFrame?: unknown; isSameDocument?: unknown };
  const url = typeof details.url === 'string' ? details.url : args[0];
  const mainFrame = typeof details.isMainFrame === 'boolean' ? details.isMainFrame : args[2];
  const sameDocument = typeof details.isSameDocument === 'boolean' ? details.isSameDocument : args[1];
  return typeof url === 'string' && mainFrame === true && sameDocument !== true ? url : undefined;
}

/** Whether a page has been anywhere yet. A blank one would paint white over the pane's empty state. */
function hasContent(url: string): boolean {
  return url !== '' && url !== 'about:blank';
}

/** Electron 35+ passes one details object; older builds passed positional arguments. */
function consoleEntry(args: ConsoleArgs): { level: string; message: string; source?: string } | null {
  const [first, ...rest] = args;
  const details = first as { level?: unknown; message?: unknown; sourceId?: unknown; lineNumber?: unknown };
  if (typeof details?.message === 'string') {
    return {
      level: String(details.level),
      message: details.message,
      source:
        typeof details.sourceId === 'string' ? `${details.sourceId}:${String(details.lineNumber ?? '')}` : undefined,
    };
  }
  if (typeof rest[0] === 'number' && typeof rest[1] === 'string') {
    const level = ['verbose', 'info', 'warning', 'error'][rest[0]] ?? 'info';
    return { level, message: rest[1], source: typeof rest[3] === 'string' ? rest[3] : undefined };
  }
  return null;
}

/**
 * One tab of a conversation's browser, as a view that can be moved between windows.
 *
 * A `WebContentsView` rather than a window of its own, because that is the only thing Electron
 * can put INSIDE the app window as a pane. It is always the child of some window: the app
 * window while the user is looking at it, and otherwise the hidden one created alongside it.
 * That hidden window keeps a parked page alive and laid out at the viewport, but it is never
 * shown, so it gives the page no surface for `capturePage` to read; see {@link capture}.
 */
export class ElectronPage implements BrowserPage {
  /** Where the view sits when it is not in the pane. Also the page's keep-alive; see above. */
  private readonly host: BrowserWindow;
  private readonly view: WebContentsView;
  // Held from construction: Electron clears `view.webContents` once the contents are destroyed,
  // and 'destroyed' handlers and late tool calls still run after that.
  private readonly webContents: WebContents;
  readonly contentsId: number;
  private parent: BaseWindow;
  private readonly events: string[] = [];
  private lastStatus: number | undefined;
  private lastError = '';
  /** Main-frame navigations committed so far; tells a load that showed nothing from one that showed a page. */
  private commits = 0;
  /** Any frame navigation invalidates a capture, even if that frame detaches before capture resolves. */
  private frameGeneration = 0;
  /** Tracks main-document replacement separately from iframe loads and in-page navigation. */
  private documentGeneration = 0;
  /** Every main-frame address since the last navigate(), redirects included, in order. */
  private hopList: string[] = [];
  /** Set by close(), so the host's own 'closed' does not run the teardown a second time. */
  private closing = false;
  /** In the app window but hidden for a moment; see hold(). */
  private held = false;
  /**
   * Live steps using the debugger, and whether they own its attachment. A timeout
   * releases only its own use so overlapping steps can finish within their deadlines.
   */
  private debuggerUsers = 0;
  private attachedDebugger = false;
  /** Agent steps running in this page right now; a popup opened during one is the agent's. */
  private acting = 0;
  private actedAt = 0;
  /** When an agent tool last took this tab, so the strip can tell a tab the model is using. */
  private agentUsedAt = 0;
  inflight = 0;
  lastNetworkAt = 0;

  constructor(
    partition: Session,
    readonly id: number,
    private readonly hooks: TabHooks
  ) {
    this.host = new BrowserWindow({
      show: false,
      ...VIEWPORT,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    markAgentBrowserWindow(this.host);
    this.view = new WebContentsView({
      webPreferences: {
        session: partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // Until it is the active tab; see setActive.
        backgroundThrottling: true,
      },
    });
    this.host.contentView.addChildView(this.view);
    this.parent = this.host;
    // The page and its host go together. Whatever closes every window (a quit, an update
    // install) closes this one too, and closing a window leaves its views' contents running: a
    // page that outlived its host could never be parked again, and every pane update threw.
    this.host.on('closed', () => {
      if (this.closing) return;
      void this.close();
      this.hooks.onClosed();
    });
    this.view.setBounds({ x: 0, y: 0, ...VIEWPORT });

    const contents = this.view.webContents;
    this.webContents = contents;
    this.contentsId = contents.id;
    // A popup would be a window nobody can see, so it becomes a tab. Only http and https: main's
    // loadURL is not bound by the rules that stop a web page opening file: itself.
    contents.setWindowOpenHandler(({ url, disposition }) => {
      const fromAgent = this.acting > 0 || Date.now() - this.actedAt < AGENT_POPUP_GRACE_MS;
      if (/^https?:/i.test(url)) this.hooks.onWindowOpen(url, fromAgent, disposition === 'background-tab');
      else this.record(`blocked a popup to ${url.slice(0, 200)}: only http and https pages open in a tab`);
      return { action: 'deny' };
    });
    // Focus inside the page means the renderer hears none of these keys.
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const shortcut = browserTabShortcut({
        code: input.code,
        shift: input.shift,
        alt: input.alt,
        primary: process.platform === 'darwin' ? input.meta : input.control,
      });
      if (!shortcut) return;
      event.preventDefault();
      this.hooks.onShortcut(shortcut);
    });
    contents.on('did-start-navigation', (event: unknown, ...args: unknown[]) => {
      this.frameGeneration += 1;
      const url = mainFrameNavigation(event, args);
      if (url !== undefined) this.documentGeneration += 1;
      this.hop(url);
    });
    contents.on('did-redirect-navigation', (event: unknown, ...args: unknown[]) => {
      this.hop(mainFrameNavigation(event, args));
    });
    contents.on('did-frame-navigate', () => {
      this.frameGeneration += 1;
    });
    contents.on('did-navigate', (_event, url, status) => {
      this.documentGeneration += 1;
      this.commits += 1;
      this.lastStatus = status;
      this.lastError = '';
      this.record(`navigated to ${url}${status ? ` (HTTP ${status})` : ''}`);
      this.hooks.onChanged();
    });
    // A route change inside a SPA never fires did-navigate, and the pane still has to learn
    // that this page is now somewhere.
    contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame) this.hooks.onChanged();
    });
    contents.on('page-title-updated', () => this.hooks.onChanged());
    // The url bar's spinner and its enabled state, which nothing else would tell it about: a
    // reload moves neither the url nor the history.
    contents.on('did-start-loading', () => {
      this.lastError = '';
      this.hooks.onChanged();
    });
    contents.on('did-stop-loading', () => this.hooks.onChanged());
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      // -3 is ERR_ABORTED: a redirect or a client-side route change replacing the load, not a failure.
      if (!isMainFrame || code === -3) return;
      this.record(`failed to load ${url}: ${description}`);
      this.fail(`${url} could not be loaded: ${description}`);
    });
    contents.on('console-message', (...args: unknown[]) => {
      const entry = consoleEntry(args as ConsoleArgs);
      if (!entry || (entry.level !== 'error' && entry.level !== 'warning')) return;
      this.record(`console ${entry.level}: ${entry.message.slice(0, 500)}${entry.source ? ` (${entry.source})` : ''}`);
    });
    contents.on('render-process-gone', (_event, details) => {
      this.record(`the page crashed (${details.reason})`);
      this.fail(`The page crashed (${details.reason}).`);
    });
    // A page that closed itself (`window.close()`) would otherwise leak its hidden host.
    contents.on('destroyed', () => {
      this.closing = true;
      if (!this.host.isDestroyed()) this.host.destroy();
      this.hooks.onClosed();
    });
  }

  /** Say why nothing arrived, and tell the pane: a silent failure is a blank pane with no reason. */
  fail(reason: string): void {
    this.lastError = reason;
    this.hooks.onChanged();
  }

  /**
   * Only the active tab runs at full speed. It is unthrottled even while parked, because parked
   * is where the agent drives it from; an inactive one is throttled like a background tab in
   * Chrome, so ten open tabs cost about what one does.
   */
  setActive(active: boolean): void {
    if (!this.webContents.isDestroyed()) this.webContents.setBackgroundThrottling(!active);
  }

  private hop(url: string | undefined): void {
    if (!url || this.hopList[this.hopList.length - 1] === url) return;
    this.hopList.push(url);
    // A tab the user only clicks through never calls navigate(), which is what resets the list.
    if (this.hopList.length > MAX_HOPS) this.hopList.splice(0, this.hopList.length - MAX_HOPS);
  }

  hops(): string[] {
    return [...this.hopList];
  }

  httpStatus(): number | undefined {
    return this.lastStatus;
  }

  record(line: string): void {
    this.events.push(line);
    if (this.events.length > MAX_BUFFERED_EVENTS) this.events.splice(0, this.events.length - MAX_BUFFERED_EVENTS);
  }

  private get contents(): WebContents {
    if (this.webContents.isDestroyed()) throw new Error('The browser was closed.');
    return this.webContents;
  }

  /** Whether this page is worth putting on screen. One that has been nowhere is not. */
  get showable(): boolean {
    return !this.gone && hasContent(this.currentUrl());
  }

  private get gone(): boolean {
    return this.webContents.isDestroyed() || this.host.isDestroyed();
  }

  /** Put the view in the app window at the pane's bounds, which are window-relative and in DIP. */
  showIn(window: BrowserWindow, bounds: BrowserPaneBounds): void {
    if (this.gone || window.isDestroyed()) return;
    this.moveTo(window);
    this.view.setBounds(bounds);
    this.view.setVisible(true);
    this.held = false;
  }

  /**
   * Off screen but left in place, at the pane's size. Unlike parking, the page does not reflow
   * to the parked viewport and back for every menu, and {@link still} captures it as it looked.
   */
  hold(): void {
    if (this.gone) return;
    this.view.setVisible(false);
    this.held = true;
  }

  /** Take the view back out of the app window, at the size every tool has always seen. */
  park(): void {
    this.held = false;
    if (this.host.isDestroyed()) {
      this.detach();
      return;
    }
    if (this.webContents.isDestroyed()) return;
    this.view.setVisible(true);
    if (this.parent === this.host) return;
    this.moveTo(this.host);
    this.view.setBounds({ x: 0, y: 0, ...VIEWPORT });
  }

  /** Out of whatever window holds the view, for a page with no host left to park in. */
  private detach(): void {
    if (this.parent !== this.host && !this.parent.isDestroyed()) this.parent.contentView.removeChildView(this.view);
    this.parent = this.host;
  }

  /** The held page as a JPEG data URL, or null when it painted nothing or took too long. */
  async still(): Promise<string | null> {
    if (this.webContents.isDestroyed()) return null;
    try {
      // `stayHidden`, or capturing would put the held view back on screen.
      const image = await within(this.webContents.capturePage(undefined, { stayHidden: true }), STILL_TIMEOUT_MS);
      if (image === TIMED_OUT || image.isEmpty()) return null;
      return `data:image/jpeg;base64,${image.toJPEG(STILL_JPEG_QUALITY).toString('base64')}`;
    } catch {
      return null;
    }
  }

  private moveTo(next: BaseWindow): void {
    if (this.parent === next || this.webContents.isDestroyed() || next.isDestroyed()) return;
    if (!this.parent.isDestroyed()) this.parent.contentView.removeChildView(this.view);
    next.contentView.addChildView(this.view);
    this.parent = next;
  }

  currentUrl(): string {
    return this.webContents.isDestroyed() ? '' : this.webContents.getURL();
  }

  get navigationGeneration(): number {
    return this.frameGeneration;
  }

  get mainDocumentGeneration(): number {
    return this.documentGeneration;
  }

  frameUrls(): string[] {
    if (this.webContents.isDestroyed()) return [];
    return this.webContents.mainFrame.framesInSubtree.map(frame => frame.url);
  }

  title(): string {
    return this.webContents.isDestroyed() ? '' : this.webContents.getTitle();
  }

  summary(): BrowserTabSummary {
    const url = this.currentUrl();
    return {
      id: this.id,
      title: this.title(),
      url: hasContent(url) ? url : '',
      loading: !this.webContents.isDestroyed() && this.webContents.isLoading(),
      agentUsedAt: this.agentUsedAt,
    };
  }

  markAgentUse(): void {
    this.agentUsedAt = Date.now();
  }

  /** Load without waiting, for a tab opened from a popup: its failures arrive as state and events. */
  open(url: string): void {
    if (!this.webContents.isDestroyed()) void this.webContents.loadURL(url).catch(() => undefined);
  }

  /** What the pane's url bar draws. A destroyed page has nothing to say and no controls to offer. */
  state(): TabBarState {
    const contents = this.webContents;
    if (contents.isDestroyed()) {
      return { url: '', canGoBack: false, canGoForward: false, loading: false, error: this.lastError };
    }
    return {
      url: hasContent(contents.getURL()) ? contents.getURL() : '',
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      loading: contents.isLoading(),
      error: this.lastError,
    };
  }

  /** Back, forward or reload, for the url bar. Doing neither of the first two is not an error. */
  go(action: BrowserGoAction): void {
    const history = this.contents.navigationHistory;
    if (action === 'reload') this.contents.reload();
    else if (action === 'back') history.goBack();
    else history.goForward();
  }

  async navigate(url: string): Promise<{ url: string; title: string; status?: number; stillLoading?: boolean }> {
    this.lastStatus = undefined;
    this.hopList = [url];
    const commitsBefore = this.commits;
    let loaded: unknown;
    try {
      loaded = await within(this.contents.loadURL(url), NAVIGATION_TIMEOUT_MS);
    } catch (err) {
      // A redirect aborts the first load but still lands somewhere; only fail if it landed nowhere.
      if (!hasContent(this.currentUrl())) throw err;
    }
    if (loaded === TIMED_OUT) {
      // Stopped rather than left running: Electron holds every page script until the main frame
      // stops loading, so the snapshot after this would wait on it forever. See script().
      this.stop();
      if (this.commits === commitsBefore) {
        const still = hasContent(this.currentUrl()) ? `The browser is still on ${this.currentUrl()}.` : '';
        throw new Error(
          `${url} did not respond within ${seconds(NAVIGATION_TIMEOUT_MS)}, so loading was stopped. ${still}`.trim()
        );
      }
      return { url: this.currentUrl(), title: this.contents.getTitle(), status: this.lastStatus, stillLoading: true };
    }
    return { url: this.currentUrl(), title: this.contents.getTitle(), status: this.lastStatus };
  }

  stop(): void {
    if (!this.webContents.isDestroyed()) this.webContents.stop();
  }

  /**
   * Run a page script, bounded.
   *
   * Electron does not run executeJavaScript until the main frame stops loading, so one request
   * that never finishes would hold every snapshot and click forever. Past the deadline a load
   * still running is stopped, which releases the script at once; a script that still does not
   * answer is a renderer busy in its own code. An action given up on that way may still land if
   * the page recovers, which the error says.
   */
  private async script<T>(code: string, what: string, userGesture = false, timeoutMs = SCRIPT_TIMEOUT_MS): Promise<T> {
    return this.asAgent(() => this.runScript<T>(code, what, userGesture, timeoutMs));
  }

  private async asAgent<T>(step: () => Promise<T>): Promise<T> {
    this.acting += 1;
    try {
      return await step();
    } finally {
      this.acting -= 1;
      this.actedAt = Date.now();
    }
  }

  private async runScript<T>(code: string, what: string, userGesture: boolean, timeoutMs: number): Promise<T> {
    const contents = this.contents;
    // Chromium may defer execution until a navigation finishes; bind the code to this call's origin.
    const origin = new URL(contents.getURL()).origin;
    const guarded = `(() => { if (location.origin !== ${JSON.stringify(origin)}) throw new Error("The page changed origin before this step could run. Read the new page before retrying."); return (${code}); })()`;
    const run = contents.executeJavaScript(guarded, userGesture) as Promise<T>;
    const first = await within(run, timeoutMs);
    if (first !== TIMED_OUT) return first;
    if (!contents.isDestroyed() && contents.isLoadingMainFrame()) {
      this.record(`stopped loading ${this.currentUrl()}: still loading after ${seconds(timeoutMs)}`);
      contents.stop();
      const released = await within(run, STOP_RELEASE_MS);
      if (released !== TIMED_OUT) return released;
    }
    throw new Error(
      `${what} did not finish within ${seconds(timeoutMs)}: the page is not responding, most likely busy ` +
        'running its own scripts. If this was an action it may still happen once the page recovers. ' +
        'Load the page again with browser_navigate, or try a different one.'
    );
  }

  async back(): Promise<void> {
    const history = this.contents.navigationHistory;
    if (!history.canGoBack()) throw new Error('There is no earlier page in this browser.');
    history.goBack();
  }

  async snapshot(maxChars: number, inView = false): Promise<BrowserSnapshot> {
    const snapshot = await this.script<unknown>(pageCall(SNAPSHOT_PAGE, maxChars, inView), 'Reading the page');
    const parsed = browserSnapshotSchema.parse(snapshot);
    this.hooks.onSnapshot(parsed);
    return parsed;
  }

  async scroll(target: ScrollTarget, expectedUrl?: string): Promise<string> {
    const outcome = await this.script<ElementOutcome>(pageCall(SCROLL_PAGE, target, expectedUrl ?? null), 'Scrolling');
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.description;
  }

  async click(ref: string): Promise<string> {
    const outcome = await this.script<ElementOutcome>(pageCall(CLICK_REF, ref), 'The click', true);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.description;
  }

  async fill(ref: string, text: string): Promise<string> {
    const outcome = await this.script<ElementOutcome>(pageCall(FILL_REF, ref, text), 'Filling the field', true);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.description;
  }

  async setFiles(ref: string, paths: readonly string[], expectedUrl: string, signal: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    const generation = this.frameGeneration;
    const assertCurrent = () => {
      active.throwIfAborted();
      if (this.currentUrl() !== expectedUrl || this.frameGeneration !== generation) {
        throw new Error('The page changed before the files could be selected. Read the new page before retrying.');
      }
    };
    assertCurrent();
    const group = randomUUID();
    try {
      const result = await within(
        this.asAgent(() =>
          this.withDebugger(this.contents, active, async cdp => {
            try {
              const { result } = (await cdp.sendCommand('Runtime.evaluate', {
                expression: pageCall(FILE_INPUT_REF, ref, paths.length, expectedUrl),
                objectGroup: group,
              })) as { result: { objectId?: string } };
              assertCurrent();
              if (!result.objectId) {
                throw new Error(
                  `[${ref}] is not an available file input for this selection. Check the latest snapshot and the input's file count.`
                );
              }
              await cdp.sendCommand('DOM.setFileInputFiles', { objectId: result.objectId, files: paths });
            } finally {
              if (!active.aborted)
                void cdp.sendCommand('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => {});
            }
          })
        ),
        SCRIPT_TIMEOUT_MS
      );
      if (result === TIMED_OUT) throw new Error('Selecting files timed out. Check the page before retrying.');
    } finally {
      controller.abort();
    }
  }

  async press(key: string): Promise<void> {
    const contents = this.contents;
    const origin = new URL(contents.getURL()).origin;
    // A parked page holds no OS focus, so Enter would not reach a form: submit it directly.
    if (key === 'Enter') {
      const submitted = await this.script<boolean>(
        `(() => { const el = document.activeElement; const form = el && el.form; if (form && el.tagName !== 'TEXTAREA') { form.requestSubmit(); return true; } return false; })()`,
        'Pressing Enter'
      );
      if (submitted) return;
    }
    if (new URL(contents.getURL()).origin !== origin) {
      throw new Error('The page changed origin before this key could be sent. Read the new page before retrying.');
    }
    await this.asAgent(async () => {
      contents.focus();
      contents.sendInputEvent({ type: 'keyDown', keyCode: key });
      if (key.length === 1) contents.sendInputEvent({ type: 'char', keyCode: key });
      contents.sendInputEvent({ type: 'keyUp', keyCode: key });
    });
  }

  async screenshot(): Promise<Buffer> {
    const controller = new AbortController();
    const frameGeneration = this.frameGeneration;
    try {
      const image = await within(this.capture(controller.signal), CAPTURE_TIMEOUT_MS);
      if (image === TIMED_OUT) {
        throw new Error(
          `The page did not paint a frame to capture within ${seconds(CAPTURE_TIMEOUT_MS)}; it is not responding.`
        );
      }
      if (frameGeneration !== this.frameGeneration) {
        throw new Error(
          'A frame changed while the screenshot was being captured. Read the settled page before retrying.'
        );
      }
      if (image.isEmpty()) throw new Error('The page rendered nothing to capture yet. Try again once it has loaded.');
      // A Retina capture is twice the viewport; the extra pixels only cost the model image tokens.
      const { width } = image.getSize();
      return (width > VIEWPORT.width ? image.resize({ width: VIEWPORT.width, quality: 'best' }) : image).toPNG();
    } finally {
      controller.abort();
    }
  }

  /** A PNG of the page laid out at `viewport` as a phone would, through DevTools, so it works off screen. */
  async screenshotAt(viewport: { width: number; height: number }): Promise<Buffer> {
    const controller = new AbortController();
    try {
      const shot = await within(
        this.withDebugger(this.contents, controller.signal, async cdp => {
          await cdp.sendCommand('Emulation.setDeviceMetricsOverride', {
            ...viewport,
            deviceScaleFactor: 1,
            mobile: true,
          });
          try {
            const { data } = (await cdp.sendCommand('Page.captureScreenshot', { format: 'png' })) as { data: string };
            return Buffer.from(data, 'base64');
          } finally {
            await cdp.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
          }
        }),
        CAPTURE_TIMEOUT_MS
      );
      if (shot === TIMED_OUT) {
        throw new Error(`The page did not paint a frame to capture within ${seconds(CAPTURE_TIMEOUT_MS)}.`);
      }
      if (shot.length === 0) throw new Error('The page rendered nothing to capture.');
      return shot;
    } finally {
      controller.abort();
    }
  }

  /**
   * `capturePage` reads the compositor surface, which only a view on screen in the pane has. A
   * parked view's host is never shown: one never in the pane rejects with "Current display
   * surface not available for capture" however long it waits, and one parked since rejects with
   * a viz error or returns a frame from before it was parked. DevTools draws a fresh frame
   * without a surface, so it takes every page off screen, and any the pane fails to capture.
   */
  private async capture(signal: AbortSignal): Promise<NativeImage> {
    const contents = this.contents;
    let failure: unknown = 'off screen';
    if (this.parent !== this.host && !this.held) {
      try {
        const image = await contents.capturePage();
        if (!image.isEmpty()) return image;
        failure = 'an empty frame';
      } catch (err) {
        failure = err;
      }
    }
    // capturePage can settle after its caller has timed out; do not start more work then.
    signal.throwIfAborted();
    try {
      return await this.withDebugger(contents, signal, async cdp => {
        const { data } = (await cdp.sendCommand('Page.captureScreenshot', { format: 'png' })) as { data: string };
        return nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
      });
    } catch (err) {
      signal.throwIfAborted();
      console.warn(`BROWSER: could not capture ${this.currentUrl()}: ${String(failure)}; DevTools: ${String(err)}`);
      throw new Error(CAPTURE_FAILED);
    }
  }

  /** A debugger something else attached is used and left attached. */
  private async withDebugger<T>(
    contents: WebContents,
    signal: AbortSignal,
    step: (cdp: WebContents['debugger']) => Promise<T>
  ): Promise<T> {
    signal.throwIfAborted();
    const cdp = contents.debugger;
    if (!cdp.isAttached()) {
      cdp.attach('1.3');
      this.attachedDebugger = true;
    }
    this.debuggerUsers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal.removeEventListener('abort', release);
      this.debuggerUsers -= 1;
      if (this.debuggerUsers === 0) this.releaseDebugger();
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      return await step(cdp);
    } finally {
      release();
    }
  }

  /** Detaching the last live step also rejects commands abandoned after their deadline. */
  private releaseDebugger(): void {
    if (!this.attachedDebugger) return;
    this.attachedDebugger = false;
    if (!this.webContents.isDestroyed() && this.webContents.debugger.isAttached()) this.webContents.debugger.detach();
  }

  async evaluate(expression: string): Promise<unknown> {
    let body: string;
    try {
      // Only parsed, never run here: it picks whether the input is one expression or statements.
      new Function(`return async () => (${expression});`);
      body = `return (${expression});`;
    } catch {
      body = expression;
    }
    const script =
      `(async () => { ${body} })().then(value => { try { return JSON.parse(JSON.stringify(value ?? null)); } ` +
      `catch { return String(value); } })`;
    return this.script<unknown>(script, 'The script', true, EVALUATE_TIMEOUT_MS);
  }

  drainEvents(): string[] {
    return this.events.splice(0, this.events.length);
  }

  async settle(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.webContents.isDestroyed()) return;
      const quiet = this.inflight === 0 && Date.now() - this.lastNetworkAt >= QUIET_MS;
      if (!this.webContents.isLoading() && quiet) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    // Out of the app window first: destroying a view that is still a child of it would tear a
    // hole in the pane the renderer is drawing around.
    this.park();
    if (!this.webContents.isDestroyed()) this.webContents.close();
    if (!this.host.isDestroyed()) this.host.destroy();
  }
}

/** What the url bar draws for a conversation that has no browser, or no window to put one in. */
export const NO_PAGE: BrowserPaneState = {
  url: '',
  canGoBack: false,
  canGoForward: false,
  loading: false,
  error: '',
  tabs: [],
  activeTabId: null,
};

/** One conversation's tabs. `active` is set exactly when `list` is not empty. */
interface SessionTabs {
  list: ElectronPage[];
  active: ElectronPage | undefined;
  /** Kept when every tab closes, so an id the agent was told about never names a different tab. */
  nextId: number;
}

/**
 * The agent's browser: an ordered list of tabs per conversation, created on first use and closed
 * with the conversation or the app. Main-process only; tools reach it through
 * {@link BrowserContext}, and the renderer reaches it through {@link setPane} and {@link tab}.
 *
 * Which tab is active lives here and nowhere else. The agent's tools act on it, the pane draws
 * it, and either side changing it is one push the other follows.
 *
 * At most one page is on screen at a time. `pane` is the renderer's standing REQUEST - which
 * conversation, and where - and `apply` is what turns it into the one view that is currently a
 * child of the app window. Holding the request rather than acting on it once is what lets a
 * page that was blank when the pane opened appear by itself the moment the agent navigates it.
 */
export class BrowserManager implements BrowserProvider {
  private readonly sessions = new Map<string, SessionTabs>();
  private readonly byContents = new Map<number, ElectronPage>();
  private readonly partitions = new Map<string, Session>();
  private readonly importers = new Map<string, CookieImporter>();
  private retention: CookieRetention;
  private retentionVersion = 0;
  private retentionWrite = Promise.resolve();
  /** `held` while the renderer has the page off screen for a moment; see {@link holdPane}. */
  private pane: { window: BrowserWindow; sessionId: string; bounds: BrowserPaneBounds; held: boolean } | undefined;
  /** The one tab that is a child of the app window, so apply never has to walk every conversation. */
  private shown: ElectronPage | undefined;
  private readonly watchedWindows = new WeakSet<BrowserWindow>();
  /** Placement failures already logged, so a wedged page logs once rather than on every event. */
  private readonly warned = new Set<string>();
  private readonly artifactViews = new ArtifactViewRegistry();
  /** The artifact each tab was opened on, so asking for it again can switch back instead of duplicating it. */
  private readonly artifactTabs = new WeakMap<ElectronPage, { key: string; content: string; url: string }>();

  constructor(
    private readonly onPageState: (sessionId: string, state: BrowserPaneState) => void = () => undefined,
    private readonly onCookieState: () => void = () => undefined,
    private readonly onSnapshot: (sessionId: string, snapshot: BrowserSnapshot) => void | Promise<void> = () =>
      undefined,
    private readonly cookiePreferencesPath?: string
  ) {
    this.retention = cookiePreferencesPath ? readCookieRetention(cookiePreferencesPath) : DEFAULT_COOKIE_RETENTION;
  }

  private partitionFor(sessionId: string): string {
    if (this.retention === 'shared') return SHARED_PARTITION;
    if (this.retention === 'until-quit') return TEMPORARY_PARTITION;
    return perSessionPartition(sessionId);
  }

  /**
   * Wipe a deleted conversation's Per session profile, whatever the mode is now. A profile that was
   * never made is left alone: opening one just to clear it would create its folder.
   */
  async forgetSession(sessionId: string): Promise<void> {
    const name = perSessionPartition(sessionId);
    // The preferences file sits in userData, next to Electron's Partitions folder.
    const folder =
      this.cookiePreferencesPath &&
      join(dirname(this.cookiePreferencesPath), 'Partitions', name.slice('persist:'.length));
    if (!this.partitions.has(name) && !(folder && existsSync(folder))) return;
    this.importers.delete(name);
    const jar = electronSession.fromPartition(name);
    await jar.clearStorageData();
    await jar.clearAuthCache();
    await jar.clearCache();
  }

  cookiesFor(sessionId: string, expectedRetention = this.retention): CookieImporter {
    if (expectedRetention !== this.retention) throw new Error('The browser cookie profile changed.');
    const partition = this.partitionFor(sessionId);
    let importer = this.importers.get(partition);
    if (!importer) {
      importer = new CookieImporter(() => this.session(partition), this.onCookieState);
      this.importers.set(partition, importer);
    }
    return importer;
  }

  async cookieState(sessionId: string): Promise<BrowserCookieState> {
    const retention = this.retention;
    return { ...(await this.cookiesFor(sessionId).state()), retention };
  }

  setCookieRetention(retention: CookieRetention): Promise<void> {
    const change = this.retentionWrite.then(async () => {
      if (retention === this.retention) return;
      if (this.cookiePreferencesPath) await privateFile(this.cookiePreferencesPath).write(JSON.stringify(retention));
      this.retention = retention;
      this.retentionVersion += 1;

      // A WebContents keeps the session it was created with, even after a reload.
      const closing: Promise<void>[] = [];
      for (const [sessionId, tabs] of this.sessions) {
        if (tabs.list.length === 0) continue;
        const pages = tabs.list.splice(0);
        tabs.active = undefined;
        if (this.shown && pages.includes(this.shown)) this.shown = undefined;
        for (const page of pages) closing.push(page.close());
        this.push(sessionId);
      }
      this.apply();
      this.onCookieState();
      await Promise.all(closing);
    });
    this.retentionWrite = change.catch(() => undefined);
    return change;
  }

  async clearCookiesOnQuit(): Promise<void> {
    await Promise.all([...this.importers.values()].map(importer => importer.clearOnQuit()));
  }

  context(
    sessionId: string,
    keepScreenshot: (bytes: Buffer, caption: string) => Promise<ChatMedia | undefined>
  ): BrowserContext {
    const retentionVersion = this.retentionVersion;
    const checkProfile = () => {
      if (retentionVersion !== this.retentionVersion) throw new Error('The browser cookie profile changed.');
    };
    // Every agent tool reaches a tab through here, so this is where a tab becomes one in use.
    const used = (tab: ElectronPage): ElectronPage => {
      tab.markAgentUse();
      this.push(sessionId);
      return tab;
    };
    const named = (id: number): ElectronPage => {
      checkProfile();
      const tab = this.sessions.get(sessionId)?.list.find(candidate => candidate.id === id);
      if (!tab) throw new Error(`There is no tab ${id}. browser_tabs with action "list" shows the open ones.`);
      return tab;
    };
    return {
      page: async () => {
        checkProfile();
        return used(this.activeTab(sessionId));
      },
      tabs: () => {
        checkProfile();
        return this.tabInfo(sessionId);
      },
      newTab: async () => {
        checkProfile();
        const tab = this.openTab(sessionId, true);
        return tab ? used(tab) : null;
      },
      selectTab: async id => {
        const tab = used(named(id));
        this.activate(sessionId, tab);
        return this.infoOf(sessionId, tab);
      },
      closeTab: async id => {
        const tab = named(id);
        const info = this.infoOf(sessionId, tab);
        await this.closeTab(sessionId, tab);
        return info;
      },
      keepScreenshot,
      usesImportedCookies: url => this.cookiesFor(sessionId).usesImportedCookies(url),
    };
  }

  /**
   * Show one conversation's active tab in the app window, or show none.
   *
   * The renderer calls this on mount, on every resize, on every conversation switch and
   * whenever something has to be drawn over the pane, so it is cheap and idempotent. It never
   * opens a tab: that waits for the url bar, the "+" or the agent, which is what keeps a browser
   * from being created for every conversation the user merely looks at - and what lets closing
   * the last tab leave the pane empty rather than reopening one on the next resize.
   */
  setPane(window: BrowserWindow, sessionId: string | null, bounds: BrowserPaneBounds | null): BrowserPaneState {
    if (!sessionId) {
      this.hidePane();
      return NO_PAGE;
    }
    if (!bounds) {
      this.holdPane(window, sessionId);
      return this.stateOf(sessionId);
    }
    this.pane = { window, sessionId, bounds, held: false };
    this.watch(window);
    this.apply();
    return this.stateOf(sessionId);
  }

  /**
   * A still of the page being held, for the pane to draw while it is off screen. Null when the
   * hold ended, or the tab changed, before the capture came back.
   */
  async freezeFrame(window: BrowserWindow, sessionId: string): Promise<string | null> {
    const page = this.shown;
    if (!page || !this.isHeld(window, sessionId)) return null;
    const still = await page.still();
    return this.shown === page && this.isHeld(window, sessionId) ? still : null;
  }

  /**
   * Open what the user typed in the url bar, in the active tab.
   *
   * Unlike the agent's `browser_navigate` there is no approval in front of this: the person
   * typing it is the person the approvals protect. The address is still resolved here rather
   * than trusted from the renderer, because the http/https rule is what keeps `file:` out of a
   * browser that bypasses every granted-roots check - and a failed load comes back as state the
   * bar can draw, not as a rejection it would have to translate.
   */
  async navigate(sessionId: string, url: string): Promise<BrowserPaneState> {
    const resolved = normalizeUrl(url);
    const page = this.activeTab(sessionId);
    try {
      await page.navigate(resolved);
    } catch (err) {
      page.fail(err instanceof Error ? err.message : String(err));
    }
    this.apply();
    return this.stateOf(sessionId);
  }

  /**
   * Show an HTML artifact full-size, from the "Open in browser" button on its card.
   *
   * The one way a `b4m-artifact:` page gets into this browser. It skips {@link navigate}'s
   * http/https rule because main mints the url here, for content the renderer already shows in
   * its sandboxed frame; typed addresses and the agent's tools still refuse the scheme. Opens a
   * new tab when the active one is showing a page, so the agent's place is not lost.
   *
   * With a `key`, a tab still showing that same artifact is brought forward instead. A tab that
   * has since navigated away, or was opened on different content, does not count.
   */
  async openArtifact(sessionId: string, title: string, content: string, key?: string): Promise<BrowserPaneState> {
    const open = key ? this.artifactTab(sessionId, key, content) : undefined;
    if (open) {
      this.activate(sessionId, open);
      return this.stateOf(sessionId);
    }
    const url = this.artifactViews.add(title, content);
    const current = this.sessions.get(sessionId)?.active;
    const page = current?.showable ? (this.openTab(sessionId, true) ?? current) : this.activeTab(sessionId);
    if (key) this.artifactTabs.set(page, { key, content, url });
    try {
      await page.navigate(url);
    } catch (err) {
      page.fail(err instanceof Error ? err.message : String(err));
    }
    this.apply();
    return this.stateOf(sessionId);
  }

  /**
   * Show a reply's updated artifacts in the tabs of `sessionId` still on an older version of them,
   * matched by the model's identifier. Each tab reloads where it is: none is opened, activated or
   * focused, and an artifact no tab is showing is left alone.
   *
   * The page is rebuilt with paneDocument, which leaves HTML verbatim as the renderer opens it, so
   * the recorded content still matches when the updated version is picked again.
   */
  refreshArtifacts(sessionId: string, artifacts: readonly ChatArtifact[]): void {
    const tabs = this.sessions.get(sessionId)?.list ?? [];
    for (const artifact of artifacts) {
      if (!artifact.identifier) continue;
      const content = paneDocument(artifact);
      for (const tab of tabs) {
        const opened = this.artifactTabs.get(tab);
        if (opened?.key !== artifact.identifier || tab.currentUrl() !== opened.url) continue;
        if (!this.artifactViews.replace(opened.url, artifact.title, content)) continue;
        opened.content = content;
        tab.go('reload');
      }
    }
  }

  private artifactTab(sessionId: string, key: string, content: string): ElectronPage | undefined {
    return this.sessions.get(sessionId)?.list.find(tab => {
      const opened = this.artifactTabs.get(tab);
      return opened?.key === key && opened.content === content && tab.currentUrl() === opened.url;
    });
  }

  /** Back, forward or reload. The resulting navigation arrives on its own as a state push. */
  go(sessionId: string, action: BrowserGoAction): BrowserPaneState {
    const page = this.sessions.get(sessionId)?.active;
    if (!page) return NO_PAGE;
    page.go(action);
    return this.stateOf(sessionId);
  }

  /** The tab strip. An id that is no longer open is ignored: the push that removed it is on its way. */
  async tab(sessionId: string, action: BrowserTabAction, tabId?: number): Promise<BrowserPaneState> {
    if (action === 'new') {
      this.openTab(sessionId, true);
      return this.stateOf(sessionId);
    }
    const tab = this.sessions.get(sessionId)?.list.find(candidate => candidate.id === tabId);
    if (tab && action === 'select') this.activate(sessionId, tab);
    if (tab && action === 'close') await this.closeTab(sessionId, tab);
    return this.stateOf(sessionId);
  }

  /**
   * The pane request is kept. Archiving closes the tabs of a conversation that stays on screen,
   * and the renderer only reports again when its bounds move, so dropping the request would
   * leave the next tab opened there invisible. For a deleted one it names nothing and is harmless.
   */
  async closeSession(sessionId: string): Promise<void> {
    const tabs = this.sessions.get(sessionId);
    // Gone before the tabs close, so each one's 'destroyed' finds nothing left to rearrange.
    this.sessions.delete(sessionId);
    if (!tabs) return;
    if (this.shown && tabs.list.includes(this.shown)) this.shown = undefined;
    await Promise.all(tabs.list.map(tab => tab.close()));
  }

  closeAll(): void {
    this.artifactViews.clear();
    this.pane = undefined;
    this.shown = undefined;
    const all = [...this.sessions.values()].flatMap(tabs => tabs.list);
    this.sessions.clear();
    for (const tab of all) void tab.close();
  }

  private isHeld(window: BrowserWindow, sessionId: string): boolean {
    const pane = this.pane;
    return pane !== undefined && pane.held && pane.window === window && pane.sessionId === sessionId;
  }

  /**
   * Null bounds for the conversation already on screen - an overlay, a drag - keep the request
   * and hide the page where it is. For any other window or conversation there is nothing to
   * keep, and the page is parked as before.
   */
  private holdPane(window: BrowserWindow, sessionId: string): void {
    const pane = this.pane;
    if (!pane || pane.window !== window || pane.sessionId !== sessionId) {
      this.hidePane();
      return;
    }
    pane.held = true;
    this.apply();
  }

  private hidePane(): void {
    this.pane = undefined;
    this.contain(() => {
      this.shown?.park();
      this.shown = undefined;
    });
  }

  /**
   * apply() runs from webContents listeners and IPC handlers, where a throw is an Uncaught
   * Exception dialog or a pane that fails every request after it. Keep tracking a possibly
   * attached page on failure, so the next update can retry parking it.
   */
  private apply(): void {
    this.contain(() => this.place());
  }

  private contain(work: () => void): void {
    try {
      work();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.warned.has(message)) return;
      this.warned.add(message);
      console.warn(`BROWSER: could not place the page: ${err instanceof Error ? err.stack : message}`);
    }
  }

  private place(): void {
    const pane = this.pane;
    const active = pane ? this.sessions.get(pane.sessionId)?.active : undefined;
    const next = pane && active?.showable && !pane.window.isDestroyed() ? active : undefined;
    // Parked first, so switching tabs or conversations can never leave the previous page over
    // the new one's pane.
    if (this.shown && this.shown !== next) this.shown.park();
    if (pane?.held) {
      // Nothing new goes up while held: a tab switched to now shows when the hold ends.
      if (this.shown !== next) this.shown = undefined;
      this.shown?.hold();
      return;
    }
    this.shown = next;
    if (next && pane) next.showIn(pane.window, pane.bounds);
  }

  /**
   * A view still parented to a window being destroyed goes with it, taking the page the
   * conversation is in the middle of using. Closing the app window on macOS leaves the app
   * running, so the page has to outlive it.
   */
  private watch(window: BrowserWindow): void {
    if (this.watchedWindows.has(window)) return;
    this.watchedWindows.add(window);
    window.on('close', () => {
      if (this.pane?.window === window) this.hidePane();
    });
  }

  private stateOf(sessionId: string): BrowserPaneState {
    const tabs = this.sessions.get(sessionId);
    if (!tabs?.active) return NO_PAGE;
    return { ...tabs.active.state(), tabs: tabs.list.map(tab => tab.summary()), activeTabId: tabs.active.id };
  }

  private push(sessionId: string): void {
    this.onPageState(sessionId, this.stateOf(sessionId));
  }

  private tabInfo(sessionId: string): BrowserTabInfo[] {
    return this.sessions.get(sessionId)?.list.map(tab => this.infoOf(sessionId, tab)) ?? [];
  }

  private infoOf(sessionId: string, tab: ElectronPage): BrowserTabInfo {
    const { id, title, url } = tab.summary();
    return { id, title, url, active: this.sessions.get(sessionId)?.active === tab };
  }

  /** The tab every page tool acts on, opened if the conversation has none. */
  private activeTab(sessionId: string): ElectronPage {
    const active = this.sessions.get(sessionId)?.active;
    if (active) return active;
    // With no tab open there is nothing to count against the cap.
    return this.openTab(sessionId, true)!;
  }

  /** A new tab at the end of the strip, or undefined at the cap. */
  private openTab(sessionId: string, activate: boolean): ElectronPage | undefined {
    let tabs = this.sessions.get(sessionId);
    if (!tabs) {
      tabs = { list: [], active: undefined, nextId: 1 };
      this.sessions.set(sessionId, tabs);
    }
    if (tabs.list.length >= MAX_BROWSER_TABS) return undefined;
    const tab: ElectronPage = new ElectronPage(this.session(this.partitionFor(sessionId)), tabs.nextId++, {
      onClosed: () => this.forget(sessionId, tab),
      onChanged: () => {
        this.push(sessionId);
        this.apply();
      },
      onSnapshot: snapshot => {
        // A script can settle after its tab closed or an account switch closed every tab.
        if (this.sessions.get(sessionId)?.list.includes(tab)) void this.recordSnapshot(sessionId, snapshot);
      },
      onWindowOpen: (url, fromAgent, background) => this.openFromPage(sessionId, tab, url, fromAgent, background),
      // Out of the input event first: Cmd+W destroys the very contents that is dispatching it.
      onShortcut: shortcut =>
        setImmediate(() => {
          if (this.byContents.has(tab.contentsId)) void this.onShortcut(sessionId, shortcut);
        }),
    });
    tabs.list.push(tab);
    this.byContents.set(tab.contentsId, tab);
    if (activate || !tabs.active) this.activate(sessionId, tab);
    else this.push(sessionId);
    return tab;
  }

  private async recordSnapshot(sessionId: string, snapshot: BrowserSnapshot): Promise<void> {
    try {
      await this.onSnapshot(sessionId, snapshot);
    } catch (error) {
      console.warn('BROWSER: could not index page snapshot:', error);
    }
  }

  /**
   * A popup or `target=_blank` link, as a tab.
   *
   * The user's own click brings it to the front, as in any browser. The agent's opens behind,
   * so the snapshot its step returns is still of the page it acted on, and the note in that
   * page's events tells it where the new one went.
   */
  private openFromPage(sessionId: string, opener: ElectronPage, url: string, fromAgent: boolean, background: boolean) {
    if (!this.sessions.get(sessionId)?.list.includes(opener)) return;
    const tab = this.openTab(sessionId, !fromAgent && !background);
    if (!tab) {
      opener.record(
        `${url} asked for a new tab, but this conversation already has ${MAX_BROWSER_TABS} tabs open, ` +
          'so it opened in this tab instead'
      );
      opener.open(url);
      return;
    }
    tab.open(url);
    const note = `${url} opened in a new tab (tab ${tab.id})`;
    if (this.sessions.get(sessionId)?.active === tab) tab.record(`${note} from tab ${opener.id}`);
    else opener.record(`${note} in the background; browser_tabs with action "select" switches to it`);
  }

  private activate(sessionId: string, tab: ElectronPage): void {
    const tabs = this.sessions.get(sessionId);
    if (!tabs) return;
    if (tabs.active !== tab) tabs.active?.setActive(false);
    tabs.active = tab;
    tab.setActive(true);
    this.push(sessionId);
    this.apply();
  }

  private async closeTab(sessionId: string, tab: ElectronPage): Promise<void> {
    this.forget(sessionId, tab);
    await tab.close();
  }

  /**
   * Take a tab out of its conversation. Runs for an explicit close and again from the tab's own
   * 'destroyed', so it has to be idempotent - and the second time the contents are already gone,
   * which is why the id it removes was read at construction.
   */
  private forget(sessionId: string, tab: ElectronPage): void {
    this.byContents.delete(tab.contentsId);
    if (this.shown === tab) this.shown = undefined;
    const tabs = this.sessions.get(sessionId);
    const index = tabs?.list.indexOf(tab) ?? -1;
    if (!tabs || index < 0) return;
    tabs.list.splice(index, 1);
    if (tabs.active === tab) {
      const neighbour = tabs.list[index] ?? tabs.list[index - 1];
      tabs.active = undefined;
      if (neighbour) {
        this.activate(sessionId, neighbour);
        return;
      }
    }
    this.push(sessionId);
    this.apply();
  }

  private async onShortcut(sessionId: string, shortcut: BrowserTabShortcut): Promise<void> {
    const tabs = this.sessions.get(sessionId);
    if (!tabs?.active) return;
    if (shortcut === 'new') {
      this.openTab(sessionId, true);
      return;
    }
    if (shortcut === 'close') {
      await this.closeTab(sessionId, tabs.active);
      return;
    }
    const step = shortcut === 'next' ? 1 : -1;
    const index = tabs.list.indexOf(tabs.active);
    const target = tabs.list[(index + step + tabs.list.length) % tabs.list.length];
    if (target) this.activate(sessionId, target);
  }

  /**
   * Hardened once: no permission prompts, no downloads, and the network listeners that feed each
   * page its failed requests. Electron allows one listener per webRequest event per session, so
   * they live here and route by webContents id.
   */
  private session(name: string): Session {
    const existing = this.partitions.get(name);
    if (existing) return existing;
    const partition = hardenSession(electronSession.fromPartition(name));
    // Only what openArtifact registered; see artifacts/artifactViews.
    partition.protocol.handle(ARTIFACT_SCHEME, request => serveArtifactView(this.artifactViews, request.url));

    const pageOf = (id: number | undefined) => (id === undefined ? undefined : this.byContents.get(id));
    partition.webRequest.onBeforeRequest((details, callback) => {
      const page = pageOf(details.webContentsId);
      if (page) {
        page.inflight += 1;
        page.lastNetworkAt = Date.now();
      }
      callback({});
    });
    partition.webRequest.onCompleted(details => {
      const page = pageOf(details.webContentsId);
      if (!page) return;
      page.inflight = Math.max(0, page.inflight - 1);
      page.lastNetworkAt = Date.now();
      if (details.statusCode >= 400) page.record(`${details.method} ${details.url} -> HTTP ${details.statusCode}`);
    });
    partition.webRequest.onErrorOccurred(details => {
      const page = pageOf(details.webContentsId);
      if (!page) return;
      page.inflight = Math.max(0, page.inflight - 1);
      page.lastNetworkAt = Date.now();
      if (details.error !== 'net::ERR_ABORTED')
        page.record(`${details.method} ${details.url} failed: ${details.error}`);
    });
    this.partitions.set(name, partition);
    return partition;
  }
}
