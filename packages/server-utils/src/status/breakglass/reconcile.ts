import {
  MAX_INCIDENT_UPDATES,
  clampBreakGlassEntry,
  parsePublicFile,
  parseSourceFile,
  summaryOutageStartMs,
  validatePublicText,
  type PublicBreakglassEntry,
  type PublicSummary,
  type StatusIncidentDoc,
  type StatusIncidentUpdateDoc,
} from '@bike4mind/common/status';
import {
  StatusComponent,
  StatusIncident,
  StatusRunState,
  STATUS_RUN_STATE_ID,
  type StatusQuarantineReason,
} from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { markIncidentDaysDirty } from '../incidents';
import { ensureRunState } from '../leases';
import { quarantineEntry } from './quarantine';
import { JOURNAL_PREFIX, breakGlassEntryHash, parseIamUserArn, type BreakGlassJournalRecord } from './entryHash';

const logger = new Logger({ metadata: { component: 'status-breakglass-reconcile' } });

export interface BreakGlassSource {
  /** breakglass.json from the public snapshot bucket; null when the object does not exist. */
  readBreakglass(): Promise<{ status: number; body: string } | null>;
  /** summary.json from the same bucket, the page's clamp input; null when the object does not exist. */
  readSummary(): Promise<string | null>;
  /** The AWS account every journal writer must belong to. */
  accountId(): Promise<string>;
  /** Every journal object whose key ends in -<nonce>.json; more than one means the nonce was reused. */
  findJournal(nonce: string): Promise<{ key: string; body: string }[]>;
}

export interface QuarantinedEntry {
  reason: StatusQuarantineReason;
  entryHash: string;
  writtenSeq: number;
  journalKey?: string;
  actorId?: string;
  entry: unknown;
}

export interface ReconcileResult {
  /** publicIds of the incidents created or updated. */
  applied: string[];
  quarantined: QuarantinedEntry[];
  appliedSeq: number;
}

export interface ReconcileOptions {
  source: BreakGlassSource;
  now: Date;
  linkHosts: string[];
}

type Verdict =
  | { ok: true; journalKey: string; actorId: string }
  | { ok: false; reason: StatusQuarantineReason; journalKey?: string; actorId?: string };

const breakGlassAuthor = (actorId: string) => `breakglass:${actorId}`;
const asDate = (value: string | null) => (value === null ? undefined : new Date(value));

function rawEntries(body: string): unknown[] {
  const parsed = JSON.parse(body) as { entries?: unknown };
  return Array.isArray(parsed.entries) ? parsed.entries : [];
}

function seqOf(entry: unknown): number | null {
  const seq = (entry as { writtenSeq?: unknown } | null)?.writtenSeq;
  return typeof seq === 'number' && Number.isInteger(seq) ? seq : null;
}

type JournalCheck = { ok: true; key: string; actorId: string } | { ok: false; key: string; actorId?: string };

/** A journal object is authentic when it holds this exact entry and names its own writer: the user of its key prefix, in our account. */
function checkRecord(key: string, body: string, hash: string, accountId: string): JournalCheck {
  let actorId: string | undefined;
  try {
    const record = JSON.parse(body) as Partial<BreakGlassJournalRecord> | null;
    // A body this file did not write (null, a scalar, no entry) must read as inauthentic, not throw: a throw here
    // would fail every tick and pin the applied seq.
    if (record === null || typeof record !== 'object' || record.entry === undefined) return { ok: false, key };
    actorId = typeof record.actorId === 'string' ? record.actorId : undefined;
    const actor = actorId === undefined ? null : parseIamUserArn(actorId);
    const keyUser = key.slice(JOURNAL_PREFIX.length).split('/')[0];
    const authentic =
      record.entryHash === hash &&
      breakGlassEntryHash(record.entry) === hash &&
      actor !== null &&
      actor.accountId === accountId &&
      actor.userName === keyUser;
    return authentic ? { ok: true, key, actorId: actorId! } : { ok: false, key, actorId };
  } catch {
    return { ok: false, key, actorId };
  }
}

async function checkJournal(
  source: BreakGlassSource,
  raw: unknown,
  entry: PublicBreakglassEntry,
  seenNonces: Set<string>
): Promise<Verdict> {
  const duplicate = seenNonces.has(entry.journalNonce);
  seenNonces.add(entry.journalNonce);
  const journals = await source.findJournal(entry.journalNonce);
  if (journals.length === 0) return { ok: false, reason: 'no_journal' };
  if (duplicate) return { ok: false, reason: 'hash_mismatch', journalKey: journals[0].key };
  const hash = breakGlassEntryHash(raw);
  const accountId = await source.accountId();
  const checks = journals.map(({ key, body }) => checkRecord(key, body, hash, accountId));
  // An object another operator drops under their own prefix with this nonce is not the writer's and is ignored.
  const authentic = checks.filter(check => check.ok);
  if (authentic.length === 1) return { ok: true, journalKey: authentic[0].key, actorId: authentic[0].actorId };
  const first = authentic[0] ?? checks[0];
  return { ok: false, reason: 'hash_mismatch', journalKey: first.key, actorId: first.actorId };
}

function parseSummary(body: string | null): PublicSummary | null {
  if (body === null) return null;
  let parsed: ReturnType<typeof parsePublicFile> | null = null;
  try {
    parsed = parsePublicFile('summary', JSON.parse(body), 'lenient');
  } catch {
    parsed = null;
  }
  if (parsed?.ok) return parsed.data as PublicSummary;
  logger.warn('[status] summary.json unreadable; break-glass clamp falls back to no outage start');
  return null;
}

function failsTextPolicy(entry: PublicBreakglassEntry, linkHosts: string[]): boolean {
  const policy = { linkHosts, acknowledged: [] };
  return (
    validatePublicText('title', entry.title, policy).errors.length > 0 ||
    entry.latestUpdates.some(update => validatePublicText('updateBody', update.body, policy).errors.length > 0)
  );
}

function toUpdates(entry: PublicBreakglassEntry, actorId: string): StatusIncidentUpdateDoc[] {
  return entry.latestUpdates.map(update => ({
    updateId: update.id,
    at: new Date(update.at),
    status: update.status,
    body: update.body,
    authorId: breakGlassAuthor(actorId),
    editHistory: [],
  }));
}

/** Writes one authenticated, clamped entry; returns a quarantine reason when the target refuses it. */
async function applyEntry(
  entry: PublicBreakglassEntry,
  journalKey: string,
  actorId: string,
  now: Date
): Promise<StatusQuarantineReason | null> {
  const slugs = [...new Set(entry.components.map(c => c.slug))];
  const known = await StatusComponent.find({ publicSlug: { $in: slugs } }, { key: 1, publicSlug: 1 }).lean<
    { key: string; publicSlug: string }[]
  >();
  const keyBySlug = new Map(known.map(c => [c.publicSlug, c.key]));
  if (keyBySlug.size !== slugs.length) return 'schema';
  const fields = {
    kind: entry.kind,
    title: entry.title,
    status: entry.status,
    impact: entry.impact,
    components: entry.components.map(c => ({ componentKey: keyBySlug.get(c.slug)!, impact: c.impact })),
    startedAt: new Date(entry.startedAt),
    resolvedAt: asDate(entry.resolvedAt),
    scheduledStartAt: asDate(entry.scheduledStartAt),
    scheduledEndAt: asDate(entry.scheduledEndAt),
    completedEarlyAt: asDate(entry.completedEarlyAt),
  };

  const existing = await StatusIncident.findOne({ publicId: entry.id }).lean<StatusIncidentDoc>();
  if (!existing) {
    const created = await StatusIncident.create({
      ...fields,
      publicId: entry.id,
      published: true,
      firstPublishedAt: now,
      source: 'break_glass',
      classification: 'standard',
      ...(entry.kind === 'incident' ? { detectedAt: fields.startedAt } : {}),
      updates: toUpdates(entry, actorId),
      version: 1,
      createdBy: breakGlassAuthor(actorId),
      breakGlass: { journalKeys: [journalKey], actorIds: [actorId], firstWrittenAt: new Date(entry.updatedAt) },
    });
    const after = created.toObject() as unknown as StatusIncidentDoc;
    await markIncidentDaysDirty({ before: { ...after, published: false }, after }, now);
    return null;
  }

  if (!existing.breakGlass || existing.retracted) return 'protected_target';
  // A re-run after a crash before the applied seq advanced: this entry is already in.
  if (existing.breakGlass.journalKeys.includes(journalKey)) {
    // The first run may have died before marking the days dirty, so mark them again (a set add, harmless twice).
    await markIncidentDaysDirty({ before: { ...existing, published: false }, after: existing }, now);
    return null;
  }
  const knownUpdates = new Set(existing.updates.map(u => u.updateId));
  const newUpdates = toUpdates(entry, actorId).filter(u => !knownUpdates.has(u.updateId));
  if (existing.updates.length + newUpdates.length > MAX_INCIDENT_UPDATES) return 'schema';
  const unset = Object.fromEntries(
    Object.entries(fields)
      .filter(([, value]) => value === undefined)
      .map(([key]) => [key, 1])
  );
  const after = await StatusIncident.findOneAndUpdate(
    { publicId: existing.publicId, version: existing.version },
    {
      $set: Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
      ...(Object.keys(unset).length ? { $unset: unset } : {}),
      $addToSet: { 'breakGlass.journalKeys': journalKey, 'breakGlass.actorIds': actorId },
      $push: { updates: { $each: newUpdates } },
      $inc: { version: 1 },
    },
    { returnDocument: 'after', runValidators: true }
  ).lean<StatusIncidentDoc>();
  // A concurrent admin write: throw so the applied seq stays put and the next tick retries.
  if (!after) throw new Error('Break-glass incident changed during reconcile');
  await markIncidentDaysDirty({ before: existing, after }, now);
  return null;
}

/**
 * Applies breakglass.json entries above StatusRunState.breakglassAppliedSeq onto StatusIncident, in
 * writtenSeq order. An entry is trusted only through its journal object (hash and writer must match);
 * anything refused is written to StatusBreakGlassQuarantine and returned. Re-running over the same file is harmless.
 */
export async function reconcileBreakGlass({ source, now, linkHosts }: ReconcileOptions): Promise<ReconcileResult> {
  await ensureRunState();
  const runState = await StatusRunState.findById(STATUS_RUN_STATE_ID, { breakglassAppliedSeq: 1 }).lean<{
    breakglassAppliedSeq?: number;
  }>();
  const appliedSeq = runState?.breakglassAppliedSeq ?? 0;
  const result: ReconcileResult = { applied: [], quarantined: [], appliedSeq };

  const response = await source.readBreakglass();
  const parsed = parseSourceFile('breakglass', response);
  if (!parsed.ok) {
    if (parsed.reason !== 'absent') logger.warn('[status] break-glass file unreadable', { reason: parsed.reason });
    return result;
  }
  const raws = rawEntries(response!.body);
  // The clamp input the CLI checked against and the page applies: the outage the published summary shows.
  const outageStartMs = summaryOutageStartMs(parseSummary(await source.readSummary()), now.getTime());
  const rawFor = (entry: PublicBreakglassEntry) =>
    raws.find(raw => {
      const candidate = raw as Partial<PublicBreakglassEntry> | null;
      return candidate?.journalNonce === entry.journalNonce && candidate.writtenSeq === entry.writtenSeq;
    });

  let processed = appliedSeq;
  for (const raw of parsed.rejectedEntries) {
    const seq = seqOf(raw);
    if (seq !== null && seq <= appliedSeq) continue;
    result.quarantined.push({
      reason: 'schema',
      entryHash: breakGlassEntryHash(raw),
      writtenSeq: seq ?? 0,
      entry: raw,
    });
    if (seq !== null) processed = Math.max(processed, seq);
  }

  const pending = parsed.data.entries
    .filter(entry => entry.writtenSeq > appliedSeq)
    .sort((a, b) => a.writtenSeq - b.writtenSeq);
  const seenNonces = new Set<string>();
  for (const entry of pending) {
    const raw = rawFor(entry) ?? entry;
    const entryHash = breakGlassEntryHash(raw);
    const quarantine = (reason: StatusQuarantineReason, extra: { journalKey?: string; actorId?: string } = {}) =>
      result.quarantined.push({ reason, entryHash, writtenSeq: entry.writtenSeq, entry: raw, ...extra });

    const verdict = await checkJournal(source, raw, entry, seenNonces);
    const stored = verdict.ok
      ? await StatusIncident.findOne({ publicId: entry.id }, { startedAt: 1 }).lean<{ startedAt?: Date }>()
      : null;
    const clamped = clampBreakGlassEntry(entry, {
      nowMs: now.getTime(),
      outageStartMs,
      publishedStartMs: stored?.startedAt ? stored.startedAt.getTime() : null,
    });
    if (!verdict.ok) quarantine(verdict.reason, { journalKey: verdict.journalKey, actorId: verdict.actorId });
    else if (failsTextPolicy(entry, linkHosts)) quarantine('text_policy', verdict);
    else if (!clamped) quarantine('schema', verdict);
    else {
      const refused = await applyEntry(clamped, verdict.journalKey, verdict.actorId, now);
      if (refused) quarantine(refused, verdict);
      else if (!result.applied.includes(entry.id)) result.applied.push(entry.id);
    }
    // Quarantined entries advance the seq so they are quarantined once, not every tick; whoever can write one can already rewrite the file.
    processed = Math.max(processed, entry.writtenSeq);
  }

  // No writer journals an override, so it has no actor to trust: quarantined like an unjournaled entry,
  // never copied into externalIgnoredUntil.
  const override = parsed.data.externalOverride;
  if (override && override.writtenSeq > appliedSeq) {
    result.quarantined.push({
      reason: 'no_journal',
      entryHash: breakGlassEntryHash(override),
      writtenSeq: override.writtenSeq,
      entry: override,
    });
    processed = Math.max(processed, override.writtenSeq);
  }
  // Quarantine rows land before the seq moves past them; both writes are idempotent on a re-run.
  for (const refused of result.quarantined) await quarantineEntry(refused);
  // Advanced only after the whole pass, so a throw re-runs every entry next tick (applying is idempotent).
  if (processed > appliedSeq) {
    await StatusRunState.updateOne(
      { _id: STATUS_RUN_STATE_ID },
      { $max: { breakglassAppliedSeq: processed } },
      { runValidators: true }
    );
    result.appliedSeq = processed;
  }
  return result;
}
