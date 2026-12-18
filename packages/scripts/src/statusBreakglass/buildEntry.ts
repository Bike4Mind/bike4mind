import { randomBytes } from 'node:crypto';
import {
  ALL_INCIDENT_STATUSES,
  COMPONENT_IMPACTS,
  INCIDENT_KINDS,
  MAX_INCIDENT_UPDATES,
  OVERALL_IMPACTS,
  PUBLIC_INCIDENT_ID_PATTERN,
  STATUS_FILE_SIZE_CAPS,
  STATUS_SCHEMA_VERSION,
  STRICT_PUBLIC_SCHEMAS,
  breakGlassClampViolations,
  summaryOutageStartMs,
  validatePublicText,
  type ComponentImpact,
  type IncidentKind,
  type IncidentStatus,
  type OverallImpact,
  type PublicBreakglass,
  type PublicBreakglassEntry,
  type PublicIncidentHead,
  type PublicSummary,
} from '@bike4mind/common/status';
import { isoUtc, parseOperatorTime, OperatorTimeError } from './timestamps';

export interface PostInput {
  /** A new incident defaults to incident / investigating / major; a follow-up defaults to the earlier entry's values. */
  kind?: string;
  status?: string;
  impact?: string;
  body: string;
  title?: string;
  /** `slug:impact` pairs. */
  components?: string[];
  startedAt?: string;
  scheduledStartAt?: string;
  scheduledEndAt?: string;
  /** Follow-up to an earlier incident instead of a new one. */
  incidentId?: string;
  acknowledged?: string[];
}

export interface BuildContext {
  nowMs: number;
  summary: PublicSummary;
  current: PublicBreakglass | null;
  random?: (bytes: number) => Buffer;
}

export type BuildResult =
  | { ok: true; entry: PublicBreakglassEntry; envelope: PublicBreakglass; warnings: string[] }
  | { ok: false; errors: string[] };

const TERMINAL_STATUSES = new Set(['resolved', 'completed', 'cancelled']);
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function newIncidentId(random: (bytes: number) => Buffer): string {
  return Array.from(random(10), byte => ID_ALPHABET[byte % ID_ALPHABET.length]).join('');
}

function oneOf<T extends string>(values: readonly T[], value: string, label: string, errors: string[]): T {
  if (!(values as readonly string[]).includes(value)) errors.push(`${label} must be one of: ${values.join(', ')}`);
  return value as T;
}

function summarySlugs(summary: PublicSummary): Set<string> {
  return new Set(summary.components.flatMap(component => [component.slug, ...component.children.map(c => c.slug)]));
}

/**
 * Builds the next breakglass.json from the current one plus one new entry, running every check reconcile
 * and the page apply: text policy, component slugs, the merge clamp, the strict schema and the size cap.
 * Entries at or below summary.breakglassAppliedSeq are already reconciled and are pruned here.
 */
export function buildBreakGlassPost(input: PostInput, context: BuildContext): BuildResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const random = context.random ?? randomBytes;
  const nowIso = isoUtc(context.nowMs);
  const linkHosts = context.summary.page.linkHosts;
  // A reconciled entry is pruned from breakglass.json, so a follow-up to it carries from the summary head.
  // Entries at or below the applied seq are already in the database and may be behind later admin edits.
  const previous:
    | Pick<
        PublicIncidentHead,
        | 'kind'
        | 'status'
        | 'impact'
        | 'title'
        | 'components'
        | 'startedAt'
        | 'scheduledStartAt'
        | 'scheduledEndAt'
        | 'updateCount'
      >
    | undefined = input.incidentId
    ? (context.current?.entries
        .filter(entry => entry.id === input.incidentId && entry.writtenSeq > context.summary.breakglassAppliedSeq)
        .at(-1) ??
      [...context.summary.activeIncidents, ...context.summary.upcomingMaintenance].find(
        head => head.id === input.incidentId
      ))
    : undefined;

  if (input.incidentId && !PUBLIC_INCIDENT_ID_PATTERN.test(input.incidentId)) {
    errors.push(`--incident must match ${PUBLIC_INCIDENT_ID_PATTERN}`);
  } else if (input.incidentId && !previous) {
    errors.push(`--incident ${input.incidentId} is not in breakglass.json or the summary's active incidents`);
  }
  if (previous && input.kind !== undefined && input.kind !== previous.kind) {
    errors.push(`--kind ${input.kind} differs from the incident being updated (${previous.kind})`);
  }
  if (previous && previous.updateCount + 1 > MAX_INCIDENT_UPDATES) {
    errors.push(`--incident ${input.incidentId} already has the maximum ${MAX_INCIDENT_UPDATES} updates`);
  }
  const kind = oneOf<IncidentKind>(INCIDENT_KINDS, input.kind ?? previous?.kind ?? 'incident', '--kind', errors);
  const status = oneOf<IncidentStatus>(
    ALL_INCIDENT_STATUSES,
    input.status ?? previous?.status ?? 'investigating',
    '--status',
    errors
  );
  const impact = oneOf<OverallImpact>(OVERALL_IMPACTS, input.impact ?? previous?.impact ?? 'major', '--impact', errors);

  const time = (value: string | undefined, label: string): number | null => {
    if (value === undefined) return null;
    try {
      return parseOperatorTime(value, context.nowMs);
    } catch (error) {
      if (!(error instanceof OperatorTimeError)) throw error;
      errors.push(`${label}: ${error.message}`);
      return null;
    }
  };
  const startedMs = time(input.startedAt, '--started');
  const scheduledStartMs = time(input.scheduledStartAt, '--scheduled-start');
  const scheduledEndMs = time(input.scheduledEndAt, '--scheduled-end');

  // Reconcile checks slugs against the database, so a component added or removed since the last published
  // summary can still be refused after the CLI accepted it.
  const knownSlugs = summarySlugs(context.summary);
  let components = previous?.components ?? [];
  if (input.components?.length) {
    components = input.components.map(spec => {
      const [slug, componentImpact = ''] = spec.split(':');
      if (!knownSlugs.has(slug)) errors.push(`Unknown component "${slug}"; known: ${[...knownSlugs].join(', ')}`);
      oneOf<ComponentImpact>(COMPONENT_IMPACTS, componentImpact, `Impact for "${slug}"`, errors);
      return { slug, impact: componentImpact as ComponentImpact };
    });
  }
  if (components.length === 0) errors.push('At least one --component slug:impact is required');

  const policy = { linkHosts, acknowledged: input.acknowledged ?? [] };
  const rawTitle = input.title ?? previous?.title ?? '';
  const title = validatePublicText('title', rawTitle, policy);
  const body = validatePublicText('updateBody', input.body, policy);
  if (title.normalized.trim() === '') errors.push('--title is required for a new incident');
  for (const [label, result] of [
    ['title', title],
    ['body', body],
  ] as const) {
    errors.push(...result.errors.map(issue => `${label}: ${issue.message}`));
    errors.push(
      ...result.unacknowledged.map(issue => `${label}: ${issue.message} (acknowledge with --ack ${issue.code})`)
    );
    warnings.push(...result.warnings.map(issue => `${label}: ${issue.message}`));
  }
  if (errors.length) return { ok: false, errors };

  const current = context.current;
  // Above the applied seq too, or a recreated file's first entry would read as already reconciled.
  const seq = Math.max(current?.seq ?? 0, context.summary.breakglassAppliedSeq) + 1;
  const entry: PublicBreakglassEntry = {
    id: input.incidentId ?? newIncidentId(random),
    kind,
    title: title.normalized,
    status,
    impact,
    components,
    startedAt: startedMs === null ? (previous?.startedAt ?? nowIso) : isoUtc(startedMs),
    resolvedAt: kind === 'incident' && TERMINAL_STATUSES.has(status) ? nowIso : null,
    scheduledStartAt: scheduledStartMs === null ? (previous?.scheduledStartAt ?? null) : isoUtc(scheduledStartMs),
    scheduledEndAt: scheduledEndMs === null ? (previous?.scheduledEndAt ?? null) : isoUtc(scheduledEndMs),
    completedEarlyAt: kind === 'maintenance' && status === 'completed' ? nowIso : null,
    updatedAt: nowIso,
    updateCount: (previous?.updateCount ?? 0) + 1,
    latestUpdates: [
      {
        id: `u_${random(16).toString('base64url')}`,
        at: nowIso,
        status,
        body: body.stored ?? body.normalized,
        edited: false,
        truncated: false,
      },
    ],
    writtenSeq: seq,
    journalNonce: random(24).toString('base64url'),
  };

  // The page lets a start reach back to the outage it can see (a stale summary); the CLI reads no
  // external.json, so it never accepts more than the page would.
  const outageStartMs = summaryOutageStartMs(context.summary, context.nowMs);
  const publishedHead = [...context.summary.activeIncidents, ...context.summary.upcomingMaintenance].find(
    head => head.id === entry.id
  );
  const clamp = breakGlassClampViolations(entry, {
    nowMs: context.nowMs,
    outageStartMs,
    publishedStartMs: publishedHead ? Date.parse(publishedHead.startedAt) : null,
  });
  if (clamp.length) {
    return {
      ok: false,
      errors: clamp.map(
        field =>
          `${field} is outside what the status page accepts for break-glass (start no earlier than 15 minutes before the outage the page sees, at most 24h back)`
      ),
    };
  }

  const appliedSeq = context.summary.breakglassAppliedSeq;
  const envelope: PublicBreakglass = {
    schemaVersion: STATUS_SCHEMA_VERSION,
    seq,
    updatedAt: nowIso,
    entries: [...(current?.entries ?? []).filter(existing => existing.writtenSeq > appliedSeq), entry],
    externalOverride: current?.externalOverride ?? null,
  };
  const strict = STRICT_PUBLIC_SCHEMAS.breakglass.safeParse(envelope);
  if (!strict.success) {
    return { ok: false, errors: strict.error.issues.map(issue => `schema: ${issue.path.join('.')}: ${issue.message}`) };
  }
  const bytes = Buffer.byteLength(JSON.stringify(envelope));
  if (bytes > STATUS_FILE_SIZE_CAPS.breakglass) {
    return {
      ok: false,
      errors: [`breakglass.json would be ${bytes} bytes, over the ${STATUS_FILE_SIZE_CAPS.breakglass} cap`],
    };
  }
  return { ok: true, entry, envelope, warnings };
}
