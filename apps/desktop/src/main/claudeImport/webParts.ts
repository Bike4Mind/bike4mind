import axios, { isAxiosError } from 'axios';
import { MAX_MEDIA_BYTES } from '../chat/media/MediaStore';
import type { ChatSession, ChatWebFile, ChatWebMedia, ChatWebParts, ChatWebPartsResult } from '@shared/chat';

/**
 * Resolves the files and media of a mirrored web chat message when it is viewed, never during a
 * sync: a long history would otherwise pull hundreds of images on first sign-in. Images and clips
 * are downloaded into the media store and kept (an image seen once shows offline); names and sizes
 * of attached files are kept too. Signed URLs are never stored.
 */

/** The authenticated client's one read this needs. */
export interface WebPartsApi {
  get<T>(url: string): Promise<T>;
}

export interface WebPartsDeps {
  api: () => WebPartsApi | null;
  /** Bytes of a signed URL, fetched without the access token (MediaApiClient.fetchGenerated). */
  fetchBytes: (url: string) => Promise<{ bytes: Buffer; contentType: string }>;
  media: { save(sessionId: string, bytes: Buffer, mimeType: string): Promise<{ url: string; byteLength: number }> };
  store: {
    get(id: string): Promise<ChatSession | null>;
    putWebParts(id: string, messageId: string, web: ChatWebParts): Promise<unknown>;
  };
  openExternal: (url: string) => void;
  /** Clock for the failure backoff (ms); Date.now when left out. */
  now?: () => number;
}

/** How long an item that failed waits before a plain view fetches it again (ms); doubles per failure. */
export const FAILED_RETRY_MS = 60_000;
/** The longest that wait grows to (ms). */
export const FAILED_RETRY_MAX_MS = 60 * 60_000;
/** Failed items remembered at most; the oldest is forgotten first. */
const FAILURE_MEMORY = 500;

/** What the quest files route returns per file; only the fields read here. */
interface WebFileDocument {
  id?: string;
  _id?: string;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
  fileUrl?: string;
  presignedUrl?: string;
}

/** Why a read failed: offline is no answer at all; missing is the web saying the thing is gone. */
type Failure = 'offline' | 'missing' | 'failed';

class WebPartError extends Error {
  constructor(readonly failure: Failure) {
    super(failure);
  }
}

function failureOf(error: unknown): Failure {
  if (error instanceof WebPartError) return error.failure;
  if (isAxiosError(error)) {
    if (!error.response) return 'offline';
    return error.response.status === 404 ? 'missing' : 'failed';
  }
  return 'failed';
}

const INLINE_IMAGE = /^image\/(png|jpeg|gif|webp)$/;

function needsFile(file: ChatWebFile): boolean {
  if (file.missing) return false;
  if (!file.name) return true;
  return INLINE_IMAGE.test(file.mimeType ?? '') && !file.mediaUrl;
}

function needsMedia(entry: ChatWebMedia): boolean {
  return entry.kind !== 'file' && !entry.mediaUrl;
}

/** What a resolve does with one item that is not local yet. */
interface ItemNotes {
  /** Still waiting out an earlier failure: report it failed without asking the web. */
  coolingDown(id: string): boolean;
  /** Record how fetching the item went wrong. */
  note(id: string, failure: Failure): void;
}

export class WebPartsResolver {
  private readonly inFlight = new Map<string, Promise<ChatWebPartsResult>>();
  /**
   * Items whose last fetch failed (not offline, not missing), by session, message and item. A
   * message is drawn again on every scroll past and every reopen, so without this one broken
   * image would be signed and downloaded again each time.
   */
  private readonly failures = new Map<string, { count: number; until: number }>();

  constructor(private readonly deps: WebPartsDeps) {}

  /**
   * Resolves what is still missing on one message; concurrent calls for it share one run. An item
   * that failed lately is reported failed again without a request, until its backoff runs out or
   * `retry` (the thread's Try again) asks for it now.
   */
  resolve(sessionId: string, messageId: string, options: { retry?: boolean } = {}): Promise<ChatWebPartsResult> {
    const key = `${sessionId}\u0000${messageId}`;
    if (options.retry) this.forgetFailures(key);
    const running = this.inFlight.get(key);
    if (running) return running;
    const run = this.resolveNow(sessionId, messageId).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private forgetFailures(messageKey: string): void {
    for (const key of this.failures.keys()) if (key.startsWith(`${messageKey}\u0000`)) this.failures.delete(key);
  }

  private recordFailure(key: string): void {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    const wait = Math.min(FAILED_RETRY_MS * 2 ** (count - 1), FAILED_RETRY_MAX_MS);
    this.failures.delete(key);
    this.failures.set(key, { count, until: this.now() + wait });
    if (this.failures.size <= FAILURE_MEMORY) return;
    const oldest = this.failures.keys().next().value;
    if (oldest !== undefined) this.failures.delete(oldest);
  }

  /** Opens an attached file or a generated file in the default browser by a freshly signed URL. */
  async open(sessionId: string, messageId: string, ref: string): Promise<boolean> {
    const found = await this.find(sessionId, messageId);
    const api = this.deps.api();
    if (!found || !api) return false;
    const { notebookId, web } = found;
    try {
      const url = web.files?.some(file => file.id === ref)
        ? urlOfDocument((await this.questFiles(api, web.questId)).get(ref))
        : web.media?.some(entry => entry.key === ref)
          ? (await this.signMedia(api, notebookId, [ref]))[ref]
          : undefined;
      if (!url) return false;
      this.deps.openExternal(url);
      return true;
    } catch {
      return false;
    }
  }

  private async find(sessionId: string, messageId: string): Promise<{ notebookId: string; web: ChatWebParts } | null> {
    const session = await this.deps.store.get(sessionId);
    const origin = session?.importOrigin;
    if (!session || origin?.kind !== 'b4m-web') return null;
    const web = session.messages.find(message => message.id === messageId)?.web;
    return web ? { notebookId: origin.sourceId, web } : null;
  }

  private async resolveNow(sessionId: string, messageId: string): Promise<ChatWebPartsResult> {
    const found = await this.find(sessionId, messageId);
    if (!found) return { web: null, failed: [], offline: false };
    const api = this.deps.api();
    if (!api) return { web: found.web, failed: [], offline: true };

    const failed: string[] = [];
    let offline = false;
    const itemKey = (id: string) => `${sessionId}\u0000${messageId}\u0000${id}`;
    const notes: ItemNotes = {
      coolingDown: id => {
        const until = this.failures.get(itemKey(id))?.until;
        if (until === undefined || until <= this.now()) return false;
        failed.push(id);
        return true;
      },
      note: (id, failure) => {
        if (failure === 'offline') offline = true;
        else failed.push(id);
        // Offline is retried when the network returns, and missing is final; only a failure waits.
        if (failure === 'failed') this.recordFailure(itemKey(id));
      },
    };
    const files = await this.resolveFiles(sessionId, api, found.web, notes);
    const media = await this.resolveMedia(sessionId, api, found.notebookId, found.web, notes);
    const web: ChatWebParts = {
      questId: found.web.questId,
      ...(files ? { files } : {}),
      ...(media ? { media } : {}),
    };
    for (const file of files ?? []) if (!needsFile(file)) this.failures.delete(itemKey(file.id));
    for (const entry of media ?? []) if (!needsMedia(entry)) this.failures.delete(itemKey(entry.key));
    if (JSON.stringify(web) !== JSON.stringify(found.web)) {
      await this.deps.store.putWebParts(sessionId, messageId, web);
    }
    return { web, failed, offline };
  }

  private async resolveFiles(
    sessionId: string,
    api: WebPartsApi,
    web: ChatWebParts,
    { coolingDown, note }: ItemNotes
  ): Promise<ChatWebFile[] | undefined> {
    const files = web.files;
    const wanted = new Set((files ?? []).filter(needsFile).flatMap(file => (coolingDown(file.id) ? [] : [file.id])));
    if (!files || wanted.size === 0) return files;
    let documents: Map<string, WebFileDocument>;
    try {
      documents = await this.questFiles(api, web.questId);
    } catch (error) {
      const failure = failureOf(error);
      if (failure === 'missing') return files.map(file => ({ ...file, missing: true as const }));
      wanted.forEach(id => note(id, failure));
      return files;
    }
    return Promise.all(
      files.map(async file => {
        if (!wanted.has(file.id)) return file;
        const document = documents.get(file.id);
        if (!document) return { ...file, missing: true as const };
        const described: ChatWebFile = {
          ...file,
          name: document.fileName || file.id,
          ...(document.mimeType ? { mimeType: document.mimeType } : {}),
          ...(typeof document.fileSize === 'number' ? { byteSize: document.fileSize } : {}),
        };
        if (!INLINE_IMAGE.test(described.mimeType ?? '') || described.mediaUrl) return described;
        try {
          const url = urlOfDocument(document);
          if (!url) throw new WebPartError('failed');
          return { ...described, mediaUrl: (await this.download(sessionId, url, described.mimeType!)).url };
        } catch (error) {
          note(file.id, failureOf(error));
          return described;
        }
      })
    );
  }

  private async resolveMedia(
    sessionId: string,
    api: WebPartsApi,
    notebookId: string,
    web: ChatWebParts,
    { coolingDown, note }: ItemNotes
  ): Promise<ChatWebMedia[] | undefined> {
    const media = web.media;
    const wanted = media?.filter(entry => needsMedia(entry) && !coolingDown(entry.key)) ?? [];
    if (!media || wanted.length === 0) return media;
    let urls: Record<string, string>;
    try {
      urls = await this.signMedia(
        api,
        notebookId,
        wanted.map(entry => entry.key)
      );
    } catch (error) {
      const failure = failureOf(error);
      wanted.forEach(entry => note(entry.key, failure));
      return media;
    }
    return Promise.all(
      media.map(async entry => {
        if (!wanted.includes(entry)) return entry;
        const url = urls[entry.key];
        try {
          if (!url) throw new WebPartError('failed');
          const stored = await this.download(sessionId, url, entry.mimeType);
          return { ...entry, mediaUrl: stored.url, byteLength: stored.byteLength };
        } catch (error) {
          note(entry.key, failureOf(error));
          return entry;
        }
      })
    );
  }

  private async questFiles(api: WebPartsApi, questId: string): Promise<Map<string, WebFileDocument>> {
    const rows = await api.get<unknown>(`/api/quests/${encodeURIComponent(questId)}/files`);
    const documents = new Map<string, WebFileDocument>();
    if (!Array.isArray(rows)) return documents;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const document = row as WebFileDocument;
      const id = document.id ?? document._id;
      if (typeof id === 'string') documents.set(id, document);
    }
    return documents;
  }

  private async signMedia(api: WebPartsApi, notebookId: string, keys: string[]): Promise<Record<string, string>> {
    const query = keys.map(key => `keys=${encodeURIComponent(key)}`).join('&');
    const response = await api.get<unknown>(`/api/sessions/${encodeURIComponent(notebookId)}/generated-media?${query}`);
    const urls = response && typeof response === 'object' ? (response as { urls?: unknown }).urls : undefined;
    if (!urls || typeof urls !== 'object') return {};
    return Object.fromEntries(
      Object.entries(urls as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    );
  }

  private async download(
    sessionId: string,
    url: string,
    mimeType: string
  ): Promise<{ url: string; byteLength: number }> {
    const fetched = await this.deps.fetchBytes(url);
    return this.deps.media.save(sessionId, fetched.bytes, mimeType || fetched.contentType);
  }
}

function urlOfDocument(document: WebFileDocument | undefined): string | undefined {
  const url = document?.fileUrl || document?.presignedUrl;
  return url && /^https?:\/\//i.test(url) ? url : undefined;
}

/** Download timeout for one signed file (ms). */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * A signed URL's bytes, fetched with a bare client so the access token never goes to the storage
 * origin. Axios errors pass through, so an unreachable network reads as offline.
 */
export async function fetchSignedBytes(url: string): Promise<{ bytes: Buffer; contentType: string }> {
  const response = await axios.get<ArrayBuffer>(url, {
    responseType: 'arraybuffer',
    timeout: DOWNLOAD_TIMEOUT_MS,
    // The media store's own cap, so a larger body is refused before it is buffered.
    maxContentLength: MAX_MEDIA_BYTES,
  });
  const header = response.headers['content-type'];
  return { bytes: Buffer.from(response.data), contentType: typeof header === 'string' ? header : '' };
}
