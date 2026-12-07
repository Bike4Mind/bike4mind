import { parseSourceFile, parsePublicFile, type PublicBreakglass, type PublicSummary } from '@bike4mind/common/status';
import {
  BREAKGLASS_KEY,
  SUMMARY_KEY,
  breakGlassEntryHash,
  journalKey,
  type BreakGlassJournalRecord,
} from '@bike4mind/server-utils/status/breakglass/entryHash';
import { buildBreakGlassPost, type PostInput } from './buildEntry';
import { formatBoth } from './timestamps';

export class PreconditionFailedError extends Error {}

/** The S3 calls the CLI makes, so tests can prove a dry run makes no write. */
export interface BreakGlassStore {
  get(bucket: string, key: string): Promise<{ body: string; etag: string } | null>;
  /** Throws PreconditionFailedError when ifMatch / ifNoneMatch does not hold. */
  put(bucket: string, key: string, body: string, condition: { ifMatch?: string; ifNoneMatch?: '*' }): Promise<void>;
}

export interface CommandContext {
  store: BreakGlassStore;
  snapshotBucket: string;
  privateBucket: string;
  /** Resolved from STS, never from a flag. */
  identity: { actorId: string; iamUserName: string };
  now: () => number;
  log: (line: string) => void;
  timeZone?: string;
}

/**
 * Whether a failed GetObject means the key does not exist. Operators hold no s3:ListBucket on the snapshot
 * bucket, so S3 answers a missing breakglass.json with 403; the post that follows is IfNoneMatch '*', so
 * reading a real 403 as absent can never overwrite the file.
 */
export function isAbsentObject(key: string, httpStatus: number | undefined): boolean {
  return httpStatus === 404 || (httpStatus === 403 && key === BREAKGLASS_KEY);
}

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_INVALID = 2;
const MAX_ATTEMPTS = 3;

async function readState(context: CommandContext) {
  const [summaryObject, breakglassObject] = await Promise.all([
    context.store.get(context.snapshotBucket, SUMMARY_KEY),
    context.store.get(context.snapshotBucket, BREAKGLASS_KEY),
  ]);
  if (!summaryObject) throw new Error(`${SUMMARY_KEY} not found in the snapshot bucket`);
  const summary = parsePublicFile('summary', JSON.parse(summaryObject.body), 'lenient');
  if (!summary.ok) throw new Error(`${SUMMARY_KEY} does not parse`);
  let current: PublicBreakglass | null = null;
  if (breakglassObject) {
    const parsed = parseSourceFile('breakglass', { status: 200, body: breakglassObject.body });
    if (!parsed.ok) throw new Error(`${BREAKGLASS_KEY} does not parse (${parsed.reason}); fix it before posting`);
    current = parsed.data;
  }
  return { summary: summary.data as PublicSummary, current, etag: breakglassObject?.etag ?? null };
}

/** Reads both files and reports what a post would build on; writes nothing. */
export async function runCheck(context: CommandContext): Promise<number> {
  const { summary, current } = await readState(context);
  context.log(`Operator: ${context.identity.actorId}`);
  context.log(`Components: ${summary.components.map(component => component.slug).join(', ')}`);
  context.log(`breakglass.json: ${current ? `seq ${current.seq}, ${current.entries.length} entries` : 'absent'}`);
  context.log(`Applied seq: ${summary.breakglassAppliedSeq}`);
  return EXIT_OK;
}

export async function runPost(input: PostInput, dryRun: boolean, context: CommandContext): Promise<number> {
  let sentNonce: string | null = null;
  let sentKey = '';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { summary, current, etag } = await readState(context);
    // A 412 can follow a PUT that landed but whose response was lost; posting again would duplicate it.
    if (sentNonce && current?.entries.some(existing => existing.journalNonce === sentNonce)) {
      context.log(`Posted. Journal: ${sentKey}`);
      return EXIT_OK;
    }
    const nowMs = context.now();
    const built = buildBreakGlassPost(input, { nowMs, summary, current });
    if (!built.ok) {
      built.errors.forEach(error => context.log(`error: ${error}`));
      return EXIT_INVALID;
    }
    built.warnings.forEach(warning => context.log(`warning: ${warning}`));
    const { entry, envelope } = built;
    context.log(`${dryRun ? 'Would post' : 'Posting'} ${entry.kind} ${entry.id} (seq ${entry.writtenSeq})`);
    context.log(`  started: ${formatBoth(Date.parse(entry.startedAt), context.timeZone)}`);
    context.log(`  written: ${formatBoth(nowMs, context.timeZone)}`);
    context.log(JSON.stringify(entry, null, 2));
    if (dryRun) return EXIT_OK;

    const entryHash = breakGlassEntryHash(entry);
    const record: BreakGlassJournalRecord = {
      entry,
      entryHash,
      actorId: context.identity.actorId,
      writtenAt: entry.updatedAt,
    };
    const key = journalKey(context.identity.iamUserName, new Date(nowMs), entry.journalNonce);
    sentNonce = entry.journalNonce;
    sentKey = key;
    await context.store.put(context.privateBucket, key, JSON.stringify(record), { ifNoneMatch: '*' });
    try {
      await context.store.put(
        context.snapshotBucket,
        BREAKGLASS_KEY,
        JSON.stringify(envelope),
        etag ? { ifMatch: etag } : { ifNoneMatch: '*' }
      );
    } catch (error) {
      if (!(error instanceof PreconditionFailedError)) throw error;
      context.log(`breakglass.json changed while posting (attempt ${attempt}); re-reading`);
      continue;
    }
    context.log(`Posted. Journal: ${key}`);
    return EXIT_OK;
  }
  context.log(`error: breakglass.json kept changing; gave up after ${MAX_ATTEMPTS} attempts`);
  return EXIT_FAILED;
}
