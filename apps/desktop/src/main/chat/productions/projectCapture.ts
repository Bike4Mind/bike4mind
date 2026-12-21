import { BrowserWindow, session, type Session } from 'electron';
import { realpath } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STUDIO_OUTPUT_DEFAULT_SIZES, type StudioOutputAspectRatio } from '@bike4mind/common';
import { APP_SESSION_PROXY, APP_WEBRTC_IP_HANDLING_POLICY } from '../../apps/appSessionPolicy';
import { isInsideFolder } from './projectScan';

const STILLS_MAX = 3;
const LOAD_TIMEOUT_MS = 15_000;
// The whole run, load included: a page that hangs after load must not hold the queue.
const CAPTURE_TIMEOUT_MS = 30_000;
const SETTLE_MS = 400;
// Two thirds of the output size: the layout matches the aspect while each still stays small to upload.
const VIEWPORT_SCALE = 2 / 3;
const PARTITION = 'project-capture';

/**
 * Whether the capture window may load `url`: a file inside `root` (both resolved, so a symlink cannot lead out) or
 * inline data. Anything else, network included, is refused.
 */
export async function captureRequestAllowed(root: string, url: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
  if (parsed.protocol !== 'file:' || parsed.host) return false;
  try {
    return isInsideFolder(root, await realpath(fileURLToPath(parsed)));
  } catch {
    return false;
  }
}

/** The page's real path, refused unless it lands inside the folder. */
export async function resolveCapturePage(folder: string, pagePath: string): Promise<{ root: string; page: string }> {
  const root = await realpath(folder);
  const page = await realpath(pagePath);
  if (!isInsideFolder(root, page)) throw new Error('The page is outside the linked folder.');
  return { root, page };
}

export function captureViewport(aspectRatio: StudioOutputAspectRatio): { width: number; height: number } {
  const size = STUDIO_OUTPUT_DEFAULT_SIZES[aspectRatio];
  return { width: Math.round(size.width * VIEWPORT_SCALE), height: Math.round(size.height * VIEWPORT_SCALE) };
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function within<T>(work: Promise<T>, ms: number, slow: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(slow)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const lockedDown = new WeakSet<object>();

/**
 * The same closed policy as the app sessions (appSessionPolicy.ts): no permission, device or capture, and traffic
 * that skips onBeforeRequest (WebRTC among it) goes to a closed proxy. Listeners are added once per session.
 */
async function lockDown(captureSession: Session): Promise<void> {
  captureSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  captureSession.setPermissionCheckHandler(() => false);
  captureSession.setDevicePermissionHandler(() => false);
  captureSession.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  if (!lockedDown.has(captureSession)) {
    lockedDown.add(captureSession);
    captureSession.on('select-hid-device', (event, _details, callback) => {
      event.preventDefault();
      callback();
    });
    captureSession.on('select-serial-port', (event, _ports, _contents, callback) => {
      event.preventDefault();
      callback('');
    });
    captureSession.on('select-usb-device', (event, _details, callback) => {
      event.preventDefault();
      callback();
    });
    captureSession.on('will-download', event => event.preventDefault());
  }
  await captureSession.setProxy({ ...APP_SESSION_PROXY });
}

// One capture at a time: the request filter is set on the one shared partition.
let queue: Promise<unknown> = Promise.resolve();

/** PNG stills of a static page, top of the page first, rendered hidden at the production's aspect ratio. */
export function captureProjectPage(options: {
  folder: string;
  pagePath: string;
  aspectRatio: StudioOutputAspectRatio;
  /** Tests shorten these. */
  timeoutMs?: number;
  settleMs?: number;
}): Promise<Buffer[]> {
  const run = queue.then(() => capture(options));
  queue = run.catch(() => undefined);
  return run;
}

async function capture(options: {
  folder: string;
  pagePath: string;
  aspectRatio: StudioOutputAspectRatio;
  timeoutMs?: number;
  settleMs?: number;
}): Promise<Buffer[]> {
  const { root, page } = await resolveCapturePage(options.folder, options.pagePath);
  const captureSession = session.fromPartition(PARTITION, { cache: false });
  captureSession.webRequest.onBeforeRequest((details, callback) => {
    void captureRequestAllowed(root, details.url).then(allowed => callback({ cancel: !allowed }));
  });
  try {
    await lockDown(captureSession);
  } catch (error) {
    captureSession.webRequest.onBeforeRequest(null);
    throw error;
  }
  const size = captureViewport(options.aspectRatio);
  const window = new BrowserWindow({
    show: false,
    width: size.width,
    height: size.height,
    useContentSize: true,
    webPreferences: {
      session: captureSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  window.webContents.setWebRTCIPHandlingPolicy(APP_WEBRTC_IP_HANDLING_POLICY);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  try {
    return await within(
      shoot(window, page, size, options.settleMs ?? SETTLE_MS),
      options.timeoutMs ?? CAPTURE_TIMEOUT_MS,
      'The page took too long to capture.'
    );
  } finally {
    window.destroy();
    captureSession.webRequest.onBeforeRequest(null);
  }
}

async function shoot(
  window: BrowserWindow,
  page: string,
  size: { width: number; height: number },
  settleMs: number
): Promise<Buffer[]> {
  await within(window.loadURL(pathToFileURL(page).toString()), LOAD_TIMEOUT_MS, 'The page took too long to load.');
  await delay(settleMs);
  const scrollHeight: unknown = await window.webContents.executeJavaScript(
    'document.documentElement.scrollHeight',
    true
  );
  const pageHeight = typeof scrollHeight === 'number' ? scrollHeight : size.height;
  const stills: Buffer[] = [];
  for (let index = 0; index < STILLS_MAX; index++) {
    const top = index * size.height;
    // A section mostly past the end of the page would repeat the last one.
    if (index > 0 && top + size.height / 3 >= pageHeight) break;
    await window.webContents.executeJavaScript(`window.scrollTo(0, ${top})`, true);
    await delay(settleMs);
    const image = await window.webContents.capturePage(undefined, { stayHidden: true });
    if (!image.isEmpty()) stills.push(image.toPNG());
  }
  return stills;
}
