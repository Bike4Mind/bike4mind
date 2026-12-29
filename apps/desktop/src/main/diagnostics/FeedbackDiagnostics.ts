import { z } from 'zod';
import { FEEDBACK_DIAGNOSTICS_LIMITS, parseFeedbackDiagnostics, type FeedbackDiagnosticEntry } from '@bike4mind/common';
import type { RequestFailure } from '@bike4mind/client-auth';
import { sessionEngineOf } from '@shared/chat';
import type { DevLogErrorReport } from '@shared/devLog';
import { REPORTED_ERROR_SOURCES, type DiagnosticsRequest } from '@shared/feedback';
import { MAX_REDACTION_INPUT, requestRoute, type DiagnosticsRedactor } from './redaction';

export const PROVIDER_TIMEOUT_MS = 500;
/** Shorter than a provider's own time, so a slow catalog costs the engine's name and not the model line. */
const CATALOG_TIMEOUT_MS = 300;

const MAX_ERRORS = 20;
const MAX_CONTEXT = FEEDBACK_DIAGNOSTICS_LIMITS.maxEntries - MAX_ERRORS;

/** The engine of a hosted model whose provider the catalog does not name. */
const HOSTED_ENGINE = 'hosted';

export type ContextEntry = { kind: 'context'; at: number; message: string };
/** Extra context lines for a chat, contributed by the engine that runs it. */
export type DiagnosticsProvider = (chat: { sessionId: string }) => ContextEntry[] | Promise<ContextEntry[]>;

export function contextEntry(key: string, value: string): ContextEntry {
  return { kind: 'context', at: Date.now(), message: `${key}: ${value}` };
}

export interface ChatSource {
  /** The chat as main lists it, or null for one it does not (a chat on another host). */
  summary(sessionId: string): { model: string; lastModel?: string; engine?: string } | null;
  /** The provider the model catalog names for a hosted model. */
  hostedEngine(model: string): Promise<string | null | undefined>;
}

export interface FeedbackDiagnosticsDeps {
  redact: DiagnosticsRedactor;
  /** `[key, value]` facts about this app and computer. */
  appFacts(): Array<[key: string, value: string]>;
  warn(message: string): void;
}

const reportedErrorSchema = z.object({
  kind: z.literal('app_error'),
  message: z
    .string()
    .transform(value => value.slice(0, MAX_REDACTION_INPUT).trim())
    .pipe(z.string().min(1)),
  source: z.enum(REPORTED_ERROR_SOURCES),
});

const requestSchema = z.object({
  sessionId: z.string().min(1).max(200).optional().catch(undefined),
  model: z.string().trim().min(1).max(500).optional().catch(undefined),
  reportedError: reportedErrorSchema.optional().catch(undefined),
});

const REQUEST_ID = /^[\w.:;=-]{1,100}$/;

function timed<T>(work: () => T | Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
    Promise.resolve()
      .then(work)
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

/**
 * What a bug report can say about the app: the last errors the user could see, in memory only, and
 * facts about the build and the open chat. Everything is redacted here, on the way in, and the list
 * handed out for preview is the one a report then sends.
 */
export class FeedbackDiagnostics {
  private errors: FeedbackDiagnosticEntry[] = [];
  private chats: ChatSource | null = null;
  private readonly providers = new Map<string, DiagnosticsProvider>();
  /** The list each window last previewed, by webContents id. */
  private readonly previews = new Map<number, { key: string; entries: Promise<FeedbackDiagnosticEntry[]> }>();

  constructor(private readonly deps: FeedbackDiagnosticsDeps) {}

  setChatSource(chats: ChatSource): void {
    this.chats = chats;
  }

  /**
   * Adds an engine's own context lines to reports about chats it runs; returns the unregister. The id
   * is the engine as reports name it: a local runtime (`localBackend`) or a hosted model's provider.
   */
  registerProvider(engineId: string, provider: DiagnosticsProvider): () => void {
    this.providers.set(engineId, provider);
    return () => {
      if (this.providers.get(engineId) === provider) this.providers.delete(engineId);
    };
  }

  /** An error shown in a toast or an alert, as the renderer sent it. Malformed input is dropped. */
  recordShownError(input: unknown): void {
    const error = reportedErrorSchema.safeParse(input);
    if (error.success) this.record(this.shownErrorEntry(error.data));
  }

  /** An uncaught renderer error, already validated by the developer log. */
  recordRendererError({ kind, name, message }: Pick<DevLogErrorReport, 'kind' | 'name' | 'message'>): void {
    this.record({
      kind: kind === 'error' ? 'app_error' : 'unhandled_rejection',
      at: Date.now(),
      message: this.deps.redact(name && !message.startsWith(name) ? `${name}: ${message}` : message),
    });
  }

  recordFailedRequest({ method, url, status, requestId }: RequestFailure): void {
    this.record({
      kind: 'failed_request',
      at: Date.now(),
      method: method.toUpperCase(),
      route: requestRoute(url),
      ...(status === undefined ? {} : { status }),
      ...(requestId && REQUEST_ID.test(requestId) ? { requestId } : {}),
    });
  }

  /** Errors oldest first with the reported one last, then the context: the server keeps the tail. */
  async collect(input: unknown): Promise<FeedbackDiagnosticEntry[]> {
    const request: DiagnosticsRequest = requestSchema.safeParse(input).data ?? {};
    const reported = request.reportedError && this.shownErrorEntry(request.reportedError);
    const captured = reported && this.errors.find(entry => isSameShownError(entry, reported));
    const errors = reported
      ? [...this.errors.filter(entry => entry !== captured).slice(1 - MAX_ERRORS), captured ?? reported]
      : [...this.errors];

    const [app, chat] = await Promise.all([
      this.run('app', () => this.deps.appFacts().map(([key, value]) => contextEntry(key, value))),
      request.sessionId ? this.chatContext(request.sessionId, request.model) : [],
    ]);
    return parseFeedbackDiagnostics([...errors, ...[...app, ...chat].slice(0, MAX_CONTEXT)]) ?? [];
  }

  /** Collects for a window's open dialog and keeps the list, so its report sends exactly this. */
  preview(windowId: number, request: unknown): Promise<FeedbackDiagnosticEntry[]> {
    const entries = this.collect(request).catch((error: unknown) => {
      this.deps.warn(`DIAGNOSTICS: could not collect: ${error instanceof Error ? error.message : 'unknown'}`);
      return [];
    });
    this.previews.set(windowId, { key: requestKey(request), entries });
    return entries;
  }

  /** The list to send: the previewed one, or a fresh one when this window previewed nothing for it. */
  forReport(windowId: number, request: unknown): Promise<FeedbackDiagnosticEntry[]> {
    const preview = this.previews.get(windowId);
    return preview?.key === requestKey(request) ? preview.entries : this.preview(windowId, request);
  }

  release(windowId: number): void {
    this.previews.delete(windowId);
  }

  private record(entry: FeedbackDiagnosticEntry): void {
    // An alert that is drawn again reports itself again, which is still one error.
    this.errors = [...this.errors.filter(held => !isSameShownError(held, entry)), entry].slice(-MAX_ERRORS);
  }

  private shownErrorEntry({ source, message }: z.output<typeof reportedErrorSchema>): FeedbackDiagnosticEntry {
    return { kind: 'app_error', at: Date.now(), message: this.deps.redact(`${source} error: ${message}`) };
  }

  private async chatContext(sessionId: string, fallbackModel: string | undefined): Promise<ContextEntry[]> {
    const facts = await timed(() => this.chatFacts(sessionId, fallbackModel), PROVIDER_TIMEOUT_MS).catch(() => null);
    if (!facts) return [];
    const provider = this.providers.get(facts.engine);
    return [
      // Known identifiers, whose length alone must not get them redacted.
      ...this.clean([contextEntry('model', facts.model), contextEntry('engine', facts.engine)], { opaque: false }),
      ...(provider ? await this.run(facts.engine, () => provider({ sessionId })) : []),
    ];
  }

  private async chatFacts(sessionId: string, fallbackModel: string | undefined) {
    const chat = this.chats?.summary(sessionId) ?? (fallbackModel ? { model: fallbackModel } : null);
    if (!chat) return null;
    const ran = chat.lastModel || chat.model;
    const engine =
      chat.engine ??
      sessionEngineOf(ran) ??
      (await timed(() => this.chats?.hostedEngine(ran), CATALOG_TIMEOUT_MS).catch(() => null)) ??
      HOSTED_ENGINE;
    return { model: ran === chat.model ? ran : `${ran} (selected: ${chat.model})`, engine };
  }

  /** One provider's lines, or none when it throws, answers late or answers with something else. */
  private async run(id: string, provider: () => ContextEntry[] | Promise<ContextEntry[]>): Promise<ContextEntry[]> {
    try {
      return this.clean(await timed(provider, PROVIDER_TIMEOUT_MS));
    } catch (error) {
      this.deps.warn(`DIAGNOSTICS: skipped the ${id} provider: ${error instanceof Error ? error.message : 'unknown'}`);
      return [];
    }
  }

  private clean(entries: ContextEntry[], options?: { opaque?: boolean }): ContextEntry[] {
    return entries.flatMap(entry =>
      entry.kind === 'context' && typeof entry.message === 'string'
        ? [{ kind: 'context', at: Date.now(), message: this.deps.redact(entry.message, options) }]
        : []
    );
  }
}

function isSameShownError(a: FeedbackDiagnosticEntry, b: FeedbackDiagnosticEntry): boolean {
  return a.message !== undefined && a.kind === b.kind && a.message === b.message;
}

function requestKey(input: unknown): string {
  const { sessionId, reportedError } = requestSchema.safeParse(input).data ?? {};
  return JSON.stringify([sessionId, reportedError]);
}
