import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isPrNumber } from '@shared/pullRequest';
import type { ReviewLinkSource, ReviewRecord } from '@shared/reviewStatus';

/** What is kept per review child. `authored` lists `owner/repo#n` keys of PRs it created itself. */
export interface StoredReview {
  record?: Omit<ReviewRecord, 'parked'>;
  authored?: string[];
}

const SOURCES: readonly ReviewLinkSource[] = ['posted', 'read', 'title'];

function normalizeRecord(value: unknown): StoredReview['record'] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { target, github, failure } = value as Partial<ReviewRecord>;
  if (!target || typeof target.owner !== 'string' || typeof target.repo !== 'string') return undefined;
  if (!isPrNumber(target.number) || typeof target.url !== 'string' || typeof target.startedAt !== 'string') {
    return undefined;
  }
  return {
    target: { ...target, source: SOURCES.includes(target.source) ? target.source : 'read' },
    ...(github && typeof github.fetchedAt === 'number' ? { github } : {}),
    ...(failure && typeof failure.reason === 'string' ? { failure } : {}),
  };
}

/**
 * Each review child's target and GitHub's last answer, in a small file beside pull-requests.json,
 * so a relaunch draws the seal before the first read. Separate from PrBindingStore because a
 * review target is not a binding; see shared/reviewStatus. Writes are serialized like that store's.
 */
export class ReviewStore {
  private cache: Map<string, StoredReview> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async all(): Promise<Map<string, StoredReview>> {
    if (this.cache) return this.cache;
    const loaded = new Map<string, StoredReview>();
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as Record<string, unknown>;
      for (const [sessionId, value] of Object.entries(parsed ?? {})) {
        const raw = value && typeof value === 'object' ? (value as StoredReview) : {};
        const record = normalizeRecord(raw.record);
        const authored = Array.isArray(raw.authored) ? raw.authored.filter(key => typeof key === 'string') : [];
        if (record || authored.length > 0) {
          loaded.set(sessionId, { ...(record && { record }), ...(authored.length > 0 && { authored }) });
        }
      }
    } catch {
      // Missing or unreadable: no session is known to review anything yet.
    }
    this.cache ??= loaded;
    return this.cache;
  }

  async set(sessionId: string, entry: StoredReview | null): Promise<void> {
    const all = await this.all();
    if (entry && (entry.record || entry.authored?.length)) all.set(sessionId, entry);
    else all.delete(sessionId);
    await this.flush();
  }

  private flush(): Promise<void> {
    const snapshot = JSON.stringify(Object.fromEntries(this.cache ?? []), null, 2);
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.path), { recursive: true });
        const temporary = `${this.path}.tmp`;
        await writeFile(temporary, snapshot, 'utf8');
        await rename(temporary, this.path);
      });
    return this.writing;
  }
}
