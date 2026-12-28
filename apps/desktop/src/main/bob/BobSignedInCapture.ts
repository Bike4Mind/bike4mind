import { session as electronSession, type Session } from 'electron';
import { z } from 'zod';
import type { BrowserSnapshot } from '@shared/browserPage';
import { ElectronPage } from '../chat/browser/BrowserManager';
import { hardenSession } from '../chat/browser/hardenedSession';
import type { ScrollTarget } from '../chat/browser/pageScripts';
import { attempt, untilStopped } from './bobAbort';
import { CONTENT_SAMPLE, contentSampleSchema, waitForContent, type ContentWait } from './bobContentWait';
import { BOB_COOKIE_PARTITION } from './BobCookies';
import { selectLinks } from './bobLinks';
import { scrollThrough, type ScrollBounds } from './bobScroll';

/** Mirrors the limits of the server's capture upload format; keep the two in step. */
export const BOB_CAPTURE_LIMITS = {
  pages: 4,
  bundleBytes: 10 * 1024 * 1024,
  screenshotBytes: Math.floor((5 * 1024 * 1024 * 3) / 4),
  markdownChars: 50_000,
  htmlChars: 500_000,
  redirects: 5,
  urlChars: 2048,
  timeoutMs: 120_000,
} as const;

export type BobCaptureLimits = { [K in keyof typeof BOB_CAPTURE_LIMITS]: number };

/** How Bob drives each page before reading it. */
export interface BobCapturePacing {
  /** The first wait for real content after a load. */
  settle: ContentWait;
  /** The wait after scrolling. */
  resettle: ContentWait;
  scroll: ScrollBounds;
}

export const BOB_CAPTURE_PACING: BobCapturePacing = {
  settle: { minMs: 5_000, quietMs: 2_000, capMs: 25_000, pollMs: 250 },
  resettle: { minMs: 0, quietMs: 2_000, capMs: 10_000, pollMs: 250 },
  scroll: { maxSteps: 8, pauseMs: 400 },
};

/** One page as the server's capture upload format holds it. Built field by field: nothing else rides along. */
export interface BobCapturedPage {
  url: string;
  /** Each address before `url`, in order; empty when it did not redirect. */
  redirects: string[];
  markdown: string;
  html: string;
  truncated: boolean;
}

export interface BobCaptureBundle {
  landingUrl: string;
  capturedAt: string;
  pages: BobCapturedPage[];
}

/** The PNGs of one page, uploaded beside the bundle in page order. */
export interface BobCaptureScreenshots {
  desktop: Buffer;
  phone: Buffer;
}

type BobCaptureFailure = { ok: false; kind: 'not-signed-in' | 'cancelled' | 'failed'; error: string };

export type BobCaptureResult =
  { ok: true; bundle: BobCaptureBundle; screenshots: BobCaptureScreenshots[] } | BobCaptureFailure;

/** The ElectronPage calls a capture needs; a fake in tests. */
export interface BobCapturePage {
  navigate(url: string): Promise<unknown>;
  hops(): string[];
  currentUrl(): string;
  readonly mainDocumentGeneration: number;
  readonly navigationGeneration: number;
  httpStatus(): number | undefined;
  checkFrames?(): void;
  /** Each string with this page's cookie values replaced, in the same order. */
  redactCookies(url: string, htmls: readonly string[]): Promise<string[]>;
  hasCookieEcho(url: string, fields: readonly string[]): Promise<boolean>;
  settle(timeoutMs: number): Promise<void>;
  snapshot(maxChars: number): Promise<Pick<BrowserSnapshot, 'text' | 'truncated'>>;
  evaluate(expression: string): Promise<unknown>;
  scroll(target: ScrollTarget, expectedUrl: string): Promise<string>;
  screenshot(): Promise<Buffer>;
  screenshotAt(viewport: { width: number; height: number }): Promise<Buffer>;
  stop(): void;
  close(): Promise<void>;
}

export const PHONE_VIEWPORT = { width: 390, height: 844 };
const SETTLE_MS = 3_000;
const SNAPSHOT_CHARS = 60_000;
const MAX_LINKS = 500;
/** A landing page with a password field and less visible text than this is a sign-in form. */
const SIGN_IN_FORM_TEXT_CHARS = 1_200;
/** Shorter values include common locales and flags. */
const MIN_SECRET_CHARS = 8;
const REDACTED = '[redacted]';

const NOT_SIGNED_IN = "You're not signed in to this site in Bob's browser, so Bob can't read it signed in.";
const NOT_READABLE = 'That is not an address Bob reads.';
const CANCELLED: BobCaptureFailure = { ok: false, kind: 'cancelled', error: 'The signed-in read was cancelled.' };
const SIGN_IN_REQUIRED: BobCaptureFailure = { ok: false, kind: 'not-signed-in', error: NOT_SIGNED_IN };
const failed = (error: string): BobCaptureFailure => ({ ok: false, kind: 'failed', error });

const SIGN_IN_PATH =
  /(^|\/)(log-?in|log_in|sign-?in|sign_in|logon|auth|authenticate|authorize|sso|oauth2?|sessions?\/new)(\/|\.|$)/i;
const SIGN_OUT_PATH = /(^|\/)(log-?out|log_out|sign-?out|sign_out|logoff|sessions?\/(destroy|delete))(\/|\.|$)/i;
const NOT_A_PAGE = /\.(pdf|zip|gz|dmg|exe|png|jpe?g|gif|webp|svg|mp4|mp3|csv|xlsx?|docx?)$/i;

const signInFormSchema = z.object({
  passwordFields: z.number().int().nonnegative(),
  textChars: z.number().int().nonnegative(),
});
const probeSchema = signInFormSchema.extend({
  text: z.string(),
  html: z.string(),
  links: z.array(z.string()),
  navLinks: z.array(z.string()),
});
type Probe = z.infer<typeof probeSchema>;

const signInFormFields = `
    passwordFields: Array.from(document.querySelectorAll('input[type=password]')).filter(el => el.getClientRects().length > 0).length,
    textChars: (document.body ? document.body.innerText : '').trim().length`;

function looksLikeSignInForm({ passwordFields, textChars }: z.infer<typeof signInFormSchema>): boolean {
  return passwordFields > 0 && textChars < SIGN_IN_FORM_TEXT_CHARS;
}

const probeScript = (htmlChars: number) =>
  `(() => {
    const anchors = Array.from(document.querySelectorAll('a[href]')).slice(0, ${MAX_LINKS});
    return {
      // innerText has no field contents, and the snapshot cuts them short.
      text: [
        document.body ? document.body.innerText : '',
        ...Array.from(document.querySelectorAll('input:not([type=hidden]):not([type=password]):not([type=checkbox]):not([type=radio]),textarea'))
          .filter(el => el.getClientRects().length > 0)
          .map(el => el.value || el.placeholder),
      ].join('\\n'),
      html: document.documentElement.outerHTML.replace(/ data-b4m-ref="\\d+"/g, '').slice(0, ${htmlChars + 1}),
      links: anchors.map(anchor => anchor.href),
      navLinks: anchors.filter(anchor => anchor.closest('nav,header,[role=navigation]')).map(anchor => anchor.href),
      ${signInFormFields}
    };
  })()`;

type DocumentIdentity = {
  url: string;
  mainDocumentGeneration: number;
};

type PageIdentity = DocumentIdentity & {
  navigationGeneration: number;
};

type Read = PageIdentity & {
  hops: string[];
  probe: Probe;
  markdown: string;
  snapshotTruncated: boolean;
  htmlTruncated: boolean;
};

const bareHost = (u: URL) => u.hostname.replace(/^www\./, '');
/** The server's own-site rule: the host or its bare/www twin, on the same port. */
export const isOwnSite = (u: URL, base: URL) => bareHost(u) === bareHost(base) && u.port === base.port;

function parse(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The typed address as the server reads it (no scheme means https), or undefined for one it refuses. */
export function landingUrlOf(raw: string, urlChars: number = BOB_CAPTURE_LIMITS.urlChars): URL | undefined {
  const trimmed = raw.trim();
  const url = parse(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  if (!url || url.port || url.username || url.password || !url.hostname.includes('.')) return undefined;
  if (/^\d+(\.\d+){3}$/.test(url.hostname)) return undefined;
  return url.href.length <= urlChars ? url : undefined;
}

const withoutHash = (url: URL) => url.href.replace(/#.*$/, '');
const LEFT_PAGE = 'The page changed during capture.';
const addressWithoutQueryOrFragment = (url: string) => url.replace(/[?#].*$/, '');

function verifyDocument(page: BobCapturePage, identity: DocumentIdentity): void {
  if (
    page.mainDocumentGeneration !== identity.mainDocumentGeneration ||
    addressWithoutQueryOrFragment(page.currentUrl()) !== addressWithoutQueryOrFragment(identity.url)
  ) {
    throw new Error(LEFT_PAGE);
  }
}

function verifyPage(page: BobCapturePage, identity: PageIdentity): void {
  if (
    page.mainDocumentGeneration !== identity.mainDocumentGeneration ||
    page.navigationGeneration !== identity.navigationGeneration ||
    page.currentUrl() !== identity.url
  ) {
    throw new Error(LEFT_PAGE);
  }
}

function captureUrl(raw: string, landing: URL): URL | undefined {
  const url = parse(raw);
  if (!url || !isOwnSite(url, landing) || url.username || url.password) return undefined;
  if (url.protocol === 'http:' && landing.protocol === 'https:') return undefined;
  return url;
}

/** Same-site page links worth reading, in page order. Never a sign-out link: following it would end the session. */
export function crawlLinks(links: readonly string[], landing: URL, visited: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const raw of links) {
    const url = captureUrl(raw, landing);
    if (!url) continue;
    if (SIGN_OUT_PATH.test(url.pathname) || NOT_A_PAGE.test(url.pathname)) continue;
    if (SIGN_IN_PATH.test(url.pathname)) continue;
    if (Array.from(url.searchParams).some(([key, value]) => SIGN_OUT_PATH.test(key) || SIGN_OUT_PATH.test(value)))
      continue;
    const href = withoutHash(url);
    if (visited.has(href) || out.includes(href)) continue;
    out.push(href);
  }
  return out;
}

const ACTION_LINE = /^\[\d+\] (\S+) ("(?:[^"\\]|\\.)*")(?: -> (.*))?/;
const FIELD = /^(input|textarea|select|checkbox|radio|switch|combobox)/;

/** A snapshot's text as markdown: headings and text kept, links as markdown links, form fields dropped. */
export function snapshotMarkdown(text: string, pageUrl: string): string {
  const out: string[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^<[a-z]+>$/.test(line) || /^image "/.test(line)) continue;
    const action = ACTION_LINE.exec(line);
    if (!action) {
      out.push(line);
      continue;
    }
    const [, kind, quoted, href] = action;
    if (FIELD.test(kind)) continue;
    let label: string;
    try {
      label = String(JSON.parse(quoted));
    } catch {
      continue;
    }
    let target: URL | undefined;
    try {
      target = kind === 'link' && href ? parse(new URL(href, pageUrl).href) : undefined;
    } catch {
      target = undefined;
    }
    if (target) out.push(`[${label.replace(/[[\]]/g, '')}](${target.href})`);
    else if (label) out.push(label);
  }
  return out.join('\n');
}

/** The hops before `url`, on the landing page's site only: the server refuses any other address. */
function redirectsOf(hops: readonly string[], url: string, landing: URL, limits: BobCaptureLimits): string[] {
  const before = [...hops];
  while (before.length > 0 && before[before.length - 1] === url) before.pop();
  return before
    .filter(hop => {
      return captureUrl(hop, landing) !== undefined && hop.length <= limits.urlChars && hop !== url;
    })
    .slice(-limits.redirects);
}

function urlDecoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** JSON string contents, with the optional escapes serializers add for `/` and for `&`, `<` and `>`. */
function jsonForms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  return [json, json.replaceAll('/', '\\/')].flatMap(form => [
    form,
    form.replace(/[&<>]/g, char => `\\u00${char.charCodeAt(0).toString(16)}`),
  ]);
}

/** The spellings of a cookie value a page can echo; none for a value too short to tell from ordinary text. */
function cookieValueForms(value: string): string[] {
  const forms = [value, urlDecoded(value)]
    .filter(plain => plain.length >= MIN_SECRET_CHARS)
    .flatMap(plain => {
      const htmlValue = plain.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      return [plain, encodeURIComponent(plain), htmlValue, htmlValue.replaceAll('"', '&quot;'), ...jsonForms(plain)];
    });
  // Hex digits in an escape may be written in either letter case.
  const hexEscape = /(?<=%)[0-9a-f]{2}|(?<=\\u)[0-9a-f]{4}/gi;
  return [
    ...new Set(
      forms.flatMap(form => [
        form,
        form.replace(hexEscape, hex => hex.toLowerCase()),
        form.replace(hexEscape, hex => hex.toUpperCase()),
      ])
    ),
  ];
}

export function includesCookieValue(fields: readonly string[], value: string): boolean {
  return cookieValueForms(value).some(form => fields.some(field => field.includes(form)));
}

/**
 * Matches are all located before any is replaced, so values that contain or overlap each other leave no
 * remainder. A value the HTML size limit cut short at the very end counts as a match.
 */
export function redactCookieValues(html: string, values: readonly string[]): string {
  const spans: Array<[number, number]> = [];
  for (const form of values.flatMap(cookieValueForms)) {
    for (let at = html.indexOf(form); at !== -1; at = html.indexOf(form, at + 1)) spans.push([at, at + form.length]);
    for (let length = Math.min(form.length - 1, html.length); length >= MIN_SECRET_CHARS; length--) {
      if (!html.endsWith(form.slice(0, length))) continue;
      spans.push([html.length - length, html.length]);
      break;
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let end = 0;
  for (const [from, to] of spans) {
    if (from >= end) out += html.slice(end, from) + REDACTED;
    end = Math.max(end, to);
  }
  return out + html.slice(end);
}

class CapturePrivacyError extends Error {}

function pageOf(read: Read, landing: URL, limits: BobCaptureLimits): BobCapturedPage {
  const markdown = read.markdown.slice(0, limits.markdownChars);
  const html = read.probe.html.slice(0, limits.htmlChars);
  return {
    url: read.url,
    redirects: redirectsOf(read.hops, read.url, landing, limits),
    markdown,
    html,
    truncated:
      read.snapshotTruncated ||
      read.htmlTruncated ||
      markdown.length < read.markdown.length ||
      html.length < read.probe.html.length,
  };
}

const bundleBytes = (bundle: BobCaptureBundle) => Buffer.byteLength(JSON.stringify(bundle));

/** The byte sizes the server's capture upload request asks for. */
export function bobCaptureSizes(bundle: Uint8Array, screenshots: readonly BobCaptureScreenshots[]) {
  return {
    bundleBytes: bundle.byteLength,
    pages: screenshots.map(({ desktop, phone }) => ({ desktop: desktop.length, phone: phone.length })),
  };
}

type CaptureSite = {
  landing: URL;
  usesImportedCookies: (origin: string) => boolean;
};

type TrackedCapture = {
  page: ElectronPage;
  site?: CaptureSite;
};

const captureSessions = new WeakMap<Session, ReturnType<typeof trackCaptureRequests>>();

function belongsToOtherImportedSite(rawUrl: string, site: CaptureSite): boolean {
  const url = parse(rawUrl);
  return !!url && !isOwnSite(url, site.landing) && site.usesImportedCookies(url.origin);
}

function trackCaptureRequests(partition: Session) {
  hardenSession(partition);
  const pages = new Map<number, TrackedCapture>();
  const pendingRequests = new Map<number, ElectronPage>();
  partition.webRequest.onBeforeRequest(({ id, webContentsId, url, resourceType }, callback) => {
    const tracking = webContentsId === undefined ? undefined : pages.get(webContentsId);
    const { page, site } = tracking ?? {};
    if (site) {
      const target = parse(url);
      if (
        (resourceType === 'mainFrame' && (!target || !isOwnSite(target, site.landing))) ||
        belongsToOtherImportedSite(url, site)
      ) {
        callback({ cancel: true });
        return;
      }
    }
    if (page) {
      // Redirects can send another start for the same request ID.
      if (!pendingRequests.has(id)) {
        pendingRequests.set(id, page);
        page.inflight += 1;
      }
      page.lastNetworkAt = Date.now();
    }
    callback({});
  });
  const finish = ({ id }: { id: number }) => {
    const page = pendingRequests.get(id);
    if (!page) return;
    pendingRequests.delete(id);
    page.inflight -= 1;
    page.lastNetworkAt = Date.now();
  };
  partition.webRequest.onCompleted(finish);
  partition.webRequest.onErrorOccurred(finish);
  return { pages, pendingRequests };
}

/** An off-screen page in Bob's signed-in partition, never shown and never in the agent's tabs. */
export function openBobCapturePage(partitionName = BOB_COOKIE_PARTITION, site?: CaptureSite): BobCapturePage {
  const ignore = () => undefined;
  const partition = electronSession.fromPartition(partitionName);
  let tracking = captureSessions.get(partition);
  if (!tracking) {
    tracking = trackCaptureRequests(partition);
    captureSessions.set(partition, tracking);
  }
  const { pages, pendingRequests } = tracking;
  const page = new ElectronPage(partition, 0, {
    onClosed: () => {
      pages.delete(page.contentsId);
      for (const [id, owner] of pendingRequests) {
        if (owner === page) pendingRequests.delete(id);
      }
      page.inflight = 0;
    },
    onChanged: ignore,
    onSnapshot: ignore,
    onWindowOpen: ignore,
    onShortcut: ignore,
  });
  pages.set(page.contentsId, { page, site });
  // A page never on screen counts as a background tab, whose throttled timers stall lazy loaders.
  page.setActive(true);
  const cookieValues = async (url: string) => {
    if (!parse(url) || page.currentUrl() !== url) throw new Error(LEFT_PAGE);
    return (await partition.cookies.get({ url })).map(cookie => cookie.value);
  };
  return Object.assign(page, {
    checkFrames: () => {
      if (site && page.frameUrls().some(url => belongsToOtherImportedSite(url, site))) {
        throw new CapturePrivacyError('The page contains another imported site and cannot be captured.');
      }
    },
    redactCookies: async (url: string, htmls: readonly string[]) => {
      const values = await cookieValues(url);
      return htmls.map(html => redactCookieValues(html, values));
    },
    hasCookieEcho: async (url: string, fields: readonly string[]) =>
      (await cookieValues(url)).some(value => includesCookieValue(fields, value)),
  });
}

/**
 * Reads a site off screen in Bob's signed-in session: the landing page, then a few same-site links,
 * within the page, size and time limits. One page is reused for every load and closed before this returns.
 */
export class BobSignedInCapture {
  private readonly limits: BobCaptureLimits;
  private readonly pacing: BobCapturePacing;

  constructor(
    private readonly openPage: (landing: URL) => BobCapturePage = () => openBobCapturePage(),
    limits: Partial<BobCaptureLimits> = {},
    pacing: Partial<BobCapturePacing> = {}
  ) {
    this.limits = { ...BOB_CAPTURE_LIMITS, ...limits };
    this.pacing = { ...BOB_CAPTURE_PACING, ...pacing };
  }

  async capture(rawUrl: string, signal?: AbortSignal): Promise<BobCaptureResult> {
    const limits = this.limits;
    const landing = landingUrlOf(rawUrl, limits.urlChars);
    if (!landing) return failed(NOT_READABLE);
    if (signal?.aborted) return CANCELLED;
    const deadline = AbortSignal.timeout(limits.timeoutMs);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const page = this.openPage(landing);
    const onStop = () => page.stop();
    if (stop.aborted) onStop();
    else stop.addEventListener('abort', onStop, { once: true });
    const bundle: BobCaptureBundle = { landingUrl: landing.href, capturedAt: new Date().toISOString(), pages: [] };
    const screenshots: BobCaptureScreenshots[] = [];
    // Kept for the whole capture: a cookie set later may already show in an earlier screenshot.
    const visibleText: string[] = [];
    try {
      const firstRead = await this.read(page, landing.href, landing, bundle, visibleText, stop);
      if (!firstRead.ok) return firstRead;
      const first = firstRead.read;
      const firstPage = this.fits(bundle, first, landing);
      const firstShots = firstPage && (await this.shots(page, first, stop));
      if (!firstPage || !firstShots) return failed('The landing page is larger than Bob can read.');
      bundle.pages.push(firstPage);
      screenshots.push(firstShots);

      const visited = new Set([withoutHash(landing), withoutHash(new URL(first.url))]);
      const attempts = selectLinks(
        first.probe.navLinks,
        first.probe.links,
        links => crawlLinks(links, landing, visited).filter(link => link.length <= limits.urlChars),
        (limits.pages - 1) * 2
      );
      for (const link of attempts) {
        if (bundle.pages.length >= limits.pages || stop.aborted) break;
        try {
          const nextRead = await this.read(page, link, landing, bundle, visibleText, stop);
          if (!nextRead.ok) continue;
          const next = nextRead.read;
          const landed = withoutHash(new URL(next.url));
          if (visited.has(landed)) continue;
          visited.add(landed);
          const candidate = this.fits(bundle, next, landing);
          if (!candidate) break;
          const shots = await this.shots(page, next, stop);
          if (!shots) continue;
          bundle.pages.push(candidate);
          screenshots.push(shots);
        } catch (error) {
          if (error instanceof CapturePrivacyError) throw error;
          if (stop.aborted) break;
        }
      }
      if (signal?.aborted) return CANCELLED;
      return { ok: true, bundle, screenshots };
    } catch (error) {
      if (signal?.aborted) return CANCELLED;
      if (deadline.aborted) return failed('The site took too long to load.');
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      stop.removeEventListener('abort', onStop);
      page.stop();
      await page.close().catch(() => undefined);
    }
  }

  private async read(
    page: BobCapturePage,
    url: string,
    landing: URL,
    bundle: BobCaptureBundle,
    visibleText: string[],
    stop: AbortSignal
  ): Promise<{ ok: true; read: Read } | BobCaptureFailure> {
    try {
      await untilStopped(() => page.navigate(url), stop);
    } catch (error) {
      if (stop.aborted) throw error;
      return failed('The site could not be loaded.');
    }
    await untilStopped(() => page.settle(SETTLE_MS), stop);
    const loaded = this.landed(page, landing);
    if (!loaded.ok) return loaded;
    await waitForContent(this.sampler(page, stop), this.pacing.settle, stop);
    // Client-side redirects (to a sign-in page, or on to a dashboard) often land during that wait.
    const settled = this.landed(page, landing);
    if (!settled.ok) return settled;
    const scrollDocument = { url: settled.url, mainDocumentGeneration: page.mainDocumentGeneration };
    const signInForm = signInFormSchema.parse(
      await untilStopped(() => page.evaluate(`(() => ({${signInFormFields}}))()`), stop)
    );
    verifyDocument(page, scrollDocument);
    if (looksLikeSignInForm(signInForm)) return SIGN_IN_REQUIRED;

    await this.scrollPage(page, scrollDocument, stop);
    verifyDocument(page, scrollDocument);
    const ready = this.landed(page, landing);
    if (!ready.ok) return ready;
    const currentUrl = ready.url;
    // Pin the settled frame tree and exact address before reading any fields for the bundle.
    const identity = { ...scrollDocument, url: currentUrl, navigationGeneration: page.navigationGeneration };
    page.checkFrames?.();
    const probe = probeSchema.parse(await untilStopped(() => page.evaluate(probeScript(this.limits.htmlChars)), stop));
    verifyPage(page, identity);
    if (looksLikeSignInForm(probe)) return SIGN_IN_REQUIRED;
    const snapshot = await untilStopped(() => page.snapshot(SNAPSHOT_CHARS), stop);
    verifyPage(page, identity);
    const hops = page.hops();
    const markdown = snapshotMarkdown(snapshot.text, currentUrl);
    let html: string;
    let hasEcho: boolean;
    try {
      // Earlier pages too: a cookie set since then may already appear in their HTML.
      const htmls = [probe.html, ...bundle.pages.map(captured => captured.html)];
      const [redacted, ...earlier] = await untilStopped(() => page.redactCookies(currentUrl, htmls), stop);
      html = redacted;
      bundle.pages.forEach((captured, i) => {
        captured.truncated ||= earlier[i].length > this.limits.htmlChars;
        captured.html = earlier[i].slice(0, this.limits.htmlChars);
      });
      visibleText.push(probe.text);
      const fields = [
        bundle.landingUrl,
        url,
        currentUrl,
        ...hops,
        ...probe.links,
        ...probe.navLinks,
        ...visibleText,
        html,
        snapshot.text,
        markdown,
        ...bundle.pages.flatMap(captured => [captured.url, ...captured.redirects, captured.markdown, captured.html]),
      ];
      hasEcho = await untilStopped(() => page.hasCookieEcho(currentUrl, fields), stop);
    } catch (error) {
      if (stop.aborted) throw error;
      throw new CapturePrivacyError('The page could not be checked for session data.');
    }
    // Treat a match as unsafe for the entire capture, including screenshots.
    if (hasEcho) throw new CapturePrivacyError('The page contains session data and cannot be captured.');
    verifyPage(page, identity);
    const read: Read = {
      ...identity,
      hops,
      probe: { ...probe, html },
      markdown,
      snapshotTruncated: snapshot.truncated,
      htmlTruncated: probe.html.length > this.limits.htmlChars,
    };
    return { ok: true, read };
  }

  /** The page's address once it has loaded, or why it cannot be read signed in. */
  private landed(page: BobCapturePage, landing: URL): { ok: true; url: string } | BobCaptureFailure {
    const url = page.currentUrl();
    const status = page.httpStatus();
    if (status === undefined || status <= 0) return failed('The site could not be loaded.');
    const current = captureUrl(url, landing);
    if (!current || status === 401 || SIGN_IN_PATH.test(current.pathname)) return SIGN_IN_REQUIRED;
    if (url.length > this.limits.urlChars) return failed(NOT_READABLE);
    if (status >= 400) return failed(`The site returned HTTP ${status}.`);
    return { ok: true, url };
  }

  private sampler(page: BobCapturePage, stop: AbortSignal) {
    return async () => {
      const parsed = contentSampleSchema.safeParse(await attempt(() => page.evaluate(CONTENT_SAMPLE), stop));
      return parsed.success ? parsed.data : undefined;
    };
  }

  private async scrollPage(page: BobCapturePage, identity: DocumentIdentity, stop: AbortSignal): Promise<void> {
    let addressChanged = false;
    const guardedPage = {
      scroll: async (target: ScrollTarget) => {
        addressChanged ||= page.currentUrl() !== identity.url;
        if (addressChanged) throw new Error(LEFT_PAGE);
        verifyDocument(page, identity);
        const movement = await page.scroll(target, identity.url);
        addressChanged ||= page.currentUrl() !== identity.url;
        return movement;
      },
    };
    const scrolled = await scrollThrough(guardedPage, this.pacing.scroll, stop);
    verifyDocument(page, identity);
    if (scrolled > 0) {
      const sample = this.sampler(page, stop);
      await waitForContent(
        () => {
          verifyDocument(page, identity);
          return sample();
        },
        this.pacing.resettle,
        stop
      );
    }
  }

  /** The page, or undefined when its address is too long or it would take the bundle over its size. */
  private fits(bundle: BobCaptureBundle, read: Read, landing: URL): BobCapturedPage | undefined {
    if (read.url.length > this.limits.urlChars) return undefined;
    const page = pageOf(read, landing, this.limits);
    return bundleBytes({ ...bundle, pages: [...bundle.pages, page] }) <= this.limits.bundleBytes ? page : undefined;
  }

  private async shots(
    page: BobCapturePage,
    identity: PageIdentity,
    stop: AbortSignal
  ): Promise<BobCaptureScreenshots | undefined> {
    verifyPage(page, identity);
    page.checkFrames?.();
    const desktop = await untilStopped(() => page.screenshot(), stop);
    verifyPage(page, identity);
    page.checkFrames?.();
    const phone = await untilStopped(() => page.screenshotAt(PHONE_VIEWPORT), stop);
    verifyPage(page, identity);
    page.checkFrames?.();
    const max = this.limits.screenshotBytes;
    return desktop.length <= max && phone.length <= max ? { desktop, phone } : undefined;
  }
}
