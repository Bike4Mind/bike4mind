import { z } from 'zod';
import { assertFullAdmin, ConflictError, NotFoundError, BadRequestError, type AuditChange } from '@bike4mind/common';
import type { StatusIncidentDoc } from '@bike4mind/common/status';
import { StatusIncident, withTransaction } from '@bike4mind/database';
import {
  addInternalNote,
  attachPostmortem,
  correctUpdate,
  createIncident,
  findIncident,
  markIncidentDaysDirty,
  postUpdate,
  publishIncident,
  reopenIncident,
  resolveIncident,
  retractIncident,
  setClassification,
  updateDraft,
  type DraftPatch,
  type IncidentChange,
} from '@bike4mind/server-utils/status/incidents';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { productIntervalKey } from '@bike4mind/server-utils/status/ecosystem';
import type {
  IncidentCreateSchema,
  IncidentListQuerySchema,
  IncidentNoteSchema,
  IncidentPatchSchema,
  IncidentPostmortemSchema,
  IncidentPublishSchema,
  IncidentReopenSchema,
  IncidentResolveSchema,
  IncidentRetractSchema,
  IncidentUpdateCorrectSchema,
  IncidentUpdateCreateSchema,
} from './schemas';
import {
  actorId,
  auditText,
  authorizePublicWrite,
  canSeeSecurityDetail,
  checkLinkAllowed,
  checkPublicText,
  describeComponents,
  incidentTarget,
  isSecurity,
  publishAfterWrite,
  requireFound,
  requireStatusStepUp,
  resolveComponentSlugs,
  sha256,
  replaceComponents,
  slugsForKeys,
  withoutStorageFields,
  type StatusRequest,
} from './shared';

type Input<S extends z.ZodType> = z.output<S>;

const LIST_FIELDS =
  'publicId kind published source classification title status impact components startedAt resolvedAt scheduledStartAt scheduledEndAt completedEarlyAt cancelledAt firstPublishedAt detectedAt postmortemDueAt retracted version createdAt updatedAt';

/** What an admin sees: no storage ids, and for a security-classified incident no notes or evidence unless entitled. */
export function incidentView(req: StatusRequest, doc: StatusIncidentDoc) {
  const visible = withoutStorageFields(doc);
  if (!isSecurity(doc) || canSeeSecurityDetail(req)) return visible;
  const { detection: _detection, ...rest } = visible;
  // Corrected-away update text stays admin-only, like the notes. List rows are loaded without updates.
  const updates = (rest.updates as typeof rest.updates | undefined)?.map(
    ({ editHistory: _editHistory, ...update }) => update
  );
  return { ...rest, ...(updates ? { updates } : {}), internalNotes: [] };
}

async function loadVisible(req: StatusRequest, publicId: string): Promise<StatusIncidentDoc> {
  const doc = requireFound(await findIncident(publicId), 'Incident not found');
  if (isSecurity(doc) && !doc.published && !canSeeSecurityDetail(req)) throw new NotFoundError('Incident not found');
  return doc;
}

/** A stale version answers 409 with the document as this caller may see it, not the raw stored one. */
function conflictWithVisibleCurrent(req: StatusRequest, error: unknown): unknown {
  if (!(error instanceof ConflictError)) return error;
  const current = error.additionalInfo?.current as StatusIncidentDoc | undefined;
  return current ? new ConflictError(error.message, { current: incidentView(req, current) }) : error;
}

/** Authorization is decided against the version the write is pinned to, so a stale caller gets 409 before any prompt. */
async function loadForWrite(req: StatusRequest, publicId: string, version: number): Promise<StatusIncidentDoc> {
  const doc = await loadVisible(req, publicId);
  if (doc.version !== version) {
    throw new ConflictError('The incident changed since it was loaded', { current: incidentView(req, doc) });
  }
  return doc;
}

/** The write and its strict audit entry commit together; a failed audit leaves nothing stored. */
async function atomically(
  req: StatusRequest,
  write: () => Promise<IncidentChange>,
  audit: (change: IncidentChange) => Promise<void>
): Promise<IncidentChange> {
  try {
    return await withTransaction(async () => {
      const change = await write();
      await markIncidentDaysDirty(change, new Date());
      await audit(change);
      return change;
    });
  } catch (error) {
    throw conflictWithVisibleCurrent(req, error);
  }
}

export async function listIncidents(req: StatusRequest, query: Input<typeof IncidentListQuerySchema>) {
  const open = ['investigating', 'identified', 'monitoring'];
  const byState = {
    all: {},
    draft: { published: false, retracted: { $exists: false } },
    active: { published: true, retracted: { $exists: false }, status: { $in: open } },
    scheduled: { published: true, retracted: { $exists: false }, kind: 'maintenance', status: 'scheduled' },
    resolved: {
      published: true,
      retracted: { $exists: false },
      status: { $in: ['resolved', 'completed', 'cancelled'] },
    },
    retracted: { retracted: { $exists: true } },
  }[query.state];
  const filter: Record<string, unknown> = {
    ...byState,
    ...(query.kind ? { kind: query.kind } : {}),
    ...(query.before
      ? {
          $or: [
            { startedAt: { $lt: query.before } },
            ...(query.beforeId ? [{ startedAt: query.before, publicId: { $gt: query.beforeId } }] : []),
          ],
        }
      : {}),
    ...(canSeeSecurityDetail(req) ? {} : { $nor: [{ classification: 'security', published: false }] }),
  };
  const rows = await StatusIncident.find(filter)
    .select(LIST_FIELDS)
    .sort({ startedAt: -1, publicId: 1 })
    .limit(query.limit + 1)
    .lean<StatusIncidentDoc[]>();
  const incidents = rows.slice(0, query.limit).map(row => incidentView(req, row));
  const last = rows.length > query.limit ? rows[query.limit - 1] : null;
  return { incidents, nextBefore: last?.startedAt ?? null, nextBeforeId: last?.publicId ?? null };
}

export async function getIncidentDetail(req: StatusRequest, publicId: string) {
  const doc = await loadVisible(req, publicId);
  const slugs = await slugsForKeys(doc.components.map(c => c.componentKey));
  return {
    incident: incidentView(req, doc),
    // A product key has no component slug to send back on an edit, so its label goes in `name` instead.
    components: doc.components.map(c =>
      c.componentKey.startsWith(productIntervalKey(''))
        ? { ...c, slug: null, name: slugs.get(c.componentKey) ?? null }
        : { ...c, slug: slugs.get(c.componentKey) ?? null, name: null }
    ),
  };
}

async function auditIncident(
  req: StatusRequest,
  action: Parameters<typeof recordAdminActionFromRequest>[1]['action'],
  change: IncidentChange,
  summary: string,
  extra: { changes?: AuditChange[]; details?: Record<string, unknown>; reason?: string } = {}
) {
  await recordAdminActionFromRequest(req, {
    action,
    target: incidentTarget(change.after),
    summary,
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.changes?.length ? { changes: extra.changes } : {}),
    details: { classification: change.after.classification, ...extra.details },
  });
}

async function afterPublicWrite(req: StatusRequest, change: IncidentChange) {
  const incident = incidentView(req, change.after);
  if (!change.before.published && !change.after.published) return { incident };
  return { incident, ...(await publishAfterWrite()) };
}

/** Title, every update body and a maintenance's planned messages, all against the text policy. */
function checkWholeIncident(doc: StatusIncidentDoc, acknowledged: readonly string[] | undefined) {
  const options = { classification: doc.classification, acknowledged };
  checkPublicText('title', doc.title, options);
  for (const update of doc.updates) checkPublicText('updateBody', update.body, options);
  for (const message of [doc.plannedMessages?.start, doc.plannedMessages?.end]) {
    if (message) checkPublicText('updateBody', message, options);
  }
}

export async function createIncidentDraft(req: StatusRequest, input: Input<typeof IncidentCreateSchema>) {
  const options = { classification: input.classification, acknowledged: input.acknowledgedWarnings };
  const title = checkPublicText('title', input.title, options);
  const body = checkPublicText('updateBody', input.body, options);
  const planned = {
    ...(input.plannedMessages?.start
      ? { start: checkPublicText('updateBody', input.plannedMessages.start, options).text }
      : {}),
    ...(input.plannedMessages?.end
      ? { end: checkPublicText('updateBody', input.plannedMessages.end, options).text }
      : {}),
  };
  const components = await resolveComponentSlugs(input.components);
  const created = await withTransaction(async () => {
    const draft = await createIncident({
      kind: input.kind,
      title: title.text,
      body: body.text,
      classification: input.classification,
      status: input.status,
      impact: input.impact,
      components,
      scheduledStartAt: input.scheduledStartAt,
      scheduledEndAt: input.scheduledEndAt,
      ...(Object.keys(planned).length > 0 ? { plannedMessages: planned } : {}),
      authorId: actorId(req),
      now: new Date(),
    });
    await auditIncident(
      req,
      'status.incident.created',
      { before: draft, after: draft },
      `Created ${draft.kind} draft ${draft.publicId}`,
      { details: { kind: draft.kind, acknowledgedWarnings: [...title.acknowledged, ...body.acknowledged] } }
    );
    return draft;
  });
  return { incident: incidentView(req, created) };
}

export async function patchIncident(req: StatusRequest, publicId: string, input: Input<typeof IncidentPatchSchema>) {
  const { version, classification, acknowledgedWarnings, ...fields } = input;
  const doc = await loadForWrite(req, publicId, version);
  const hasFields = Object.values(fields).some(value => value !== undefined);
  const classificationChange = classification !== undefined && classification !== doc.classification;
  const lowering = classificationChange && classification === 'standard';
  if (lowering) assertFullAdmin(req.user, 'lower the classification of an incident');
  if (doc.published && hasFields) {
    throw new BadRequestError('A published incident changes through updates');
  }
  if (classificationChange) await requireStatusStepUp(req);

  const effective = classification ?? doc.classification;
  const options = { classification: effective, acknowledged: acknowledgedWarnings };
  const patch: DraftPatch = {
    ...(classificationChange ? { classification } : {}),
    ...(fields.title !== undefined ? { title: checkPublicText('title', fields.title, options).text } : {}),
    ...(fields.body !== undefined ? { body: checkPublicText('updateBody', fields.body, options).text } : {}),
    ...(fields.status ? { status: fields.status } : {}),
    ...(fields.impact ? { impact: fields.impact } : {}),
    ...(fields.components ? { components: await replaceComponents(doc.components, fields.components) } : {}),
    ...(fields.scheduledStartAt ? { scheduledStartAt: fields.scheduledStartAt } : {}),
    ...(fields.scheduledEndAt ? { scheduledEndAt: fields.scheduledEndAt } : {}),
    ...(fields.plannedMessages
      ? {
          plannedMessages: {
            ...(fields.plannedMessages.start
              ? { start: checkPublicText('updateBody', fields.plannedMessages.start, options).text }
              : {}),
            ...(fields.plannedMessages.end
              ? { end: checkPublicText('updateBody', fields.plannedMessages.end, options).text }
              : {}),
          },
        }
      : {}),
  };

  if (!hasFields && !classificationChange) throw new BadRequestError('Nothing to change');
  const change = await atomically(
    req,
    () => (hasFields ? updateDraft(publicId, version, patch) : setClassification(publicId, version, classification!)),
    async written => {
      const security = written.before.classification === 'security' || written.after.classification === 'security';
      if (hasFields) {
        const slugs = await slugsForKeys(
          [...written.before.components, ...written.after.components].map(c => c.componentKey)
        );
        await auditIncident(req, 'status.incident.updated', written, `Edited draft ${publicId}`, {
          changes: draftChanges(written, security, slugs),
        });
      }
      if (classificationChange) {
        await auditIncident(
          req,
          lowering ? 'status.incident.classification_lowered' : 'status.incident.classification_raised',
          written,
          `${lowering ? 'Lowered' : 'Raised'} the classification of ${publicId}`,
          { changes: [{ field: 'classification', before: doc.classification, after: effective }] }
        );
      }
    }
  );
  return { incident: incidentView(req, change.after) };
}

function draftChanges(change: IncidentChange, security: boolean, slugs: ReadonlyMap<string, string>): AuditChange[] {
  const { before, after } = change;
  const changes: AuditChange[] = [];
  const track = (field: string, from: unknown, to: unknown) => {
    if (JSON.stringify(from) !== JSON.stringify(to)) changes.push({ field, before: from, after: to });
  };
  track('title', auditText(security, before.title), auditText(security, after.title));
  track('body', auditText(security, before.updates[0]?.body ?? ''), auditText(security, after.updates[0]?.body ?? ''));
  track('status', before.status, after.status);
  track('impact', before.impact, after.impact);
  track('components', describeComponents(before.components, slugs), describeComponents(after.components, slugs));
  track('scheduledStartAt', before.scheduledStartAt, after.scheduledStartAt);
  track('scheduledEndAt', before.scheduledEndAt, after.scheduledEndAt);
  return changes;
}

export async function publishDraft(req: StatusRequest, publicId: string, input: Input<typeof IncidentPublishSchema>) {
  const doc = await loadForWrite(req, publicId, input.version);
  await authorizePublicWrite(req, doc);
  checkWholeIncident(doc, input.acknowledgedWarnings);
  const change = await atomically(
    req,
    () => publishIncident(publicId, input.version, new Date()),
    written =>
      auditIncident(req, 'status.incident.published', written, `Published ${publicId}`, {
        details: { kind: written.after.kind, acknowledgedWarnings: input.acknowledgedWarnings ?? [] },
      })
  );
  return afterPublicWrite(req, change);
}

export async function addIncidentUpdate(
  req: StatusRequest,
  publicId: string,
  input: Input<typeof IncidentUpdateCreateSchema>
) {
  const doc = await loadForWrite(req, publicId, input.version);
  await authorizePublicWrite(req, doc);
  const body = checkPublicText('updateBody', input.body, {
    classification: doc.classification,
    acknowledged: input.acknowledgedWarnings,
  });
  const components = input.components ? await replaceComponents(doc.components, input.components) : undefined;
  const change = await atomically(
    req,
    () =>
      postUpdate(
        publicId,
        input.version,
        {
          status: input.status,
          body: body.text,
          impact: input.impact,
          components,
          scheduledEndAt: input.scheduledEndAt,
        },
        actorId(req),
        new Date()
      ),
    async written => {
      const slugs = await slugsForKeys(
        [...written.before.components, ...written.after.components].map(c => c.componentKey)
      );
      const posted = written.after.updates.at(-1);
      await auditIncident(req, 'status.incident.updated', written, `Posted an update to ${publicId}`, {
        changes: [
          { field: 'status', before: written.before.status, after: written.after.status },
          { field: 'impact', before: written.before.impact, after: written.after.impact },
          {
            field: 'components',
            before: describeComponents(written.before.components, slugs),
            after: describeComponents(written.after.components, slugs),
          },
          { field: 'scheduledEndAt', before: written.before.scheduledEndAt, after: written.after.scheduledEndAt },
        ].filter(c => JSON.stringify(c.before) !== JSON.stringify(c.after)),
        details: {
          updateId: posted?.updateId,
          body: sha256(body.text),
          acknowledgedWarnings: body.acknowledged,
        },
      });
    }
  );
  return afterPublicWrite(req, change);
}

export async function correctIncidentUpdate(
  req: StatusRequest,
  publicId: string,
  input: Input<typeof IncidentUpdateCorrectSchema>
) {
  const doc = await loadForWrite(req, publicId, input.version);
  await authorizePublicWrite(req, doc);
  const body = checkPublicText('updateBody', input.body, {
    classification: doc.classification,
    acknowledged: input.acknowledgedWarnings,
  });
  const change = await atomically(
    req,
    () => correctUpdate(publicId, input.version, input.updateId, body.text, actorId(req), new Date()),
    written => {
      const previous = written.before.updates.find(update => update.updateId === input.updateId);
      return auditIncident(req, 'status.incident.corrected', written, `Corrected an update on ${publicId}`, {
        changes: [{ field: 'updateBody', before: sha256(previous?.body ?? ''), after: sha256(body.text) }],
        details: { updateId: input.updateId, acknowledgedWarnings: body.acknowledged },
      });
    }
  );
  return afterPublicWrite(req, change);
}

export async function resolveIncidentRoute(
  req: StatusRequest,
  publicId: string,
  input: Input<typeof IncidentResolveSchema>
) {
  const doc = await loadForWrite(req, publicId, input.version);
  await authorizePublicWrite(req, doc);
  const body = checkPublicText('updateBody', input.body, {
    classification: doc.classification,
    acknowledged: input.acknowledgedWarnings,
  });
  const change = await atomically(
    req,
    () =>
      resolveIncident(publicId, input.version, { body: body.text, outcome: input.outcome }, actorId(req), new Date()),
    written =>
      auditIncident(req, 'status.incident.resolved', written, `Closed ${publicId} as ${written.after.status}`, {
        changes: [{ field: 'status', before: written.before.status, after: written.after.status }],
        details: { body: sha256(body.text), acknowledgedWarnings: body.acknowledged },
      })
  );
  return afterPublicWrite(req, change);
}

export async function reopenIncidentRoute(
  req: StatusRequest,
  publicId: string,
  input: Input<typeof IncidentReopenSchema>
) {
  const doc = await loadForWrite(req, publicId, input.version);
  await authorizePublicWrite(req, doc);
  const body = checkPublicText('updateBody', input.body, {
    classification: doc.classification,
    acknowledged: input.acknowledgedWarnings,
  });
  const change = await atomically(
    req,
    () => reopenIncident(publicId, input.version, { body: body.text, status: input.status }, actorId(req), new Date()),
    written =>
      auditIncident(req, 'status.incident.reopened', written, `Reopened ${publicId}`, {
        changes: [{ field: 'status', before: written.before.status, after: written.after.status }],
        details: { body: sha256(body.text), acknowledgedWarnings: body.acknowledged },
      })
  );
  return afterPublicWrite(req, change);
}

export async function addNote(req: StatusRequest, publicId: string, input: Input<typeof IncidentNoteSchema>) {
  const doc = await loadVisible(req, publicId);
  const updated = await addInternalNote(publicId, input.body, actorId(req), new Date());
  await recordAdminActionFromRequest(req, {
    action: 'status.incident.note_added',
    target: incidentTarget(doc),
    summary: `Added an internal note to ${publicId}`,
    details: { classification: doc.classification, note: sha256(input.body) },
  });
  return { incident: incidentView(req, updated) };
}

export async function attachIncidentPostmortem(
  req: StatusRequest,
  publicId: string,
  input: Input<typeof IncidentPostmortemSchema>
) {
  const doc = await loadForWrite(req, publicId, input.version);
  await authorizePublicWrite(req, doc);
  const url = input.url === undefined ? undefined : checkLinkAllowed(input.url);
  const body =
    input.body === undefined
      ? undefined
      : checkPublicText('postmortemBody', input.body, {
          classification: doc.classification,
          acknowledged: input.acknowledgedWarnings,
        });
  const change = await atomically(
    req,
    () => attachPostmortem(publicId, input.version, { url, body: body?.text }, new Date()),
    written =>
      auditIncident(req, 'status.incident.postmortem_attached', written, `Attached a postmortem to ${publicId}`, {
        details: {
          url: url === undefined ? undefined : auditText(isSecurity(doc), url),
          body: body ? sha256(body.text) : undefined,
          acknowledgedWarnings: body?.acknowledged ?? [],
        },
      })
  );
  return afterPublicWrite(req, change);
}

export async function retractIncidentRoute(
  req: StatusRequest,
  publicId: string,
  input: Input<typeof IncidentRetractSchema>
) {
  const doc = await loadForWrite(req, publicId, input.version);
  assertFullAdmin(req.user, 'retract an incident');
  await requireStatusStepUp(req);
  const change = await atomically(
    req,
    () => retractIncident(publicId, input.version, actorId(req), input.reason, new Date()),
    written =>
      auditIncident(req, 'status.incident.retracted', written, `Retracted ${publicId}`, {
        reason: input.reason,
        details: { wasPublished: doc.published },
      })
  );
  return afterPublicWrite(req, change);
}
