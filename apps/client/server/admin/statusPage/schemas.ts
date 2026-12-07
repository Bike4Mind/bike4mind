import { z } from 'zod';
import { AdminActionReasonSchema } from '@bike4mind/common';
import {
  COMPONENT_IMPACTS,
  COMPONENT_STATES,
  COMPONENT_VISIBILITIES,
  INCIDENT_CLASSIFICATIONS,
  INCIDENT_KINDS,
  OVERALL_IMPACTS,
  PUBLIC_INCIDENT_ID_PATTERN,
  PUBLIC_SLUG_PATTERN,
} from '@bike4mind/common/status';

const version = z.number().int().min(1);
const text = z.string().min(1).max(30_000);
const timestamp = z.iso.datetime({ offset: true }).transform(value => new Date(value));
const slug = z.string().regex(PUBLIC_SLUG_PATTERN);
const acknowledgedWarnings = z.array(z.string().min(1).max(64)).max(20).optional();
const authorableStatus = z.enum(['investigating', 'identified', 'monitoring']);
const plannedMessages = z.object({ start: text.optional(), end: text.optional() }).strict();
const components = z.array(z.object({ slug, impact: z.enum(COMPONENT_IMPACTS) }).strict()).max(60);

const withAtLeastOne = <T extends z.ZodType<Record<string, unknown>>>(schema: T, ignore: string[]) =>
  schema.refine(value => Object.keys(value).some(key => !ignore.includes(key)), 'Nothing to change');

export const IncidentListQuerySchema = z
  .object({
    state: z.enum(['all', 'draft', 'active', 'scheduled', 'resolved', 'retracted']).default('all'),
    kind: z.enum(INCIDENT_KINDS).optional(),
    before: timestamp.optional(),
    beforeId: z.string().regex(PUBLIC_INCIDENT_ID_PATTERN).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
  .refine(query => !query.beforeId || query.before !== undefined, {
    message: 'beforeId needs before',
    path: ['beforeId'],
  });

export const IncidentCreateSchema = z
  .object({
    kind: z.enum(INCIDENT_KINDS).default('incident'),
    title: text,
    body: text,
    classification: z.enum(INCIDENT_CLASSIFICATIONS).default('standard'),
    status: authorableStatus.optional(),
    impact: z.enum(OVERALL_IMPACTS).optional(),
    components: components.default([]),
    scheduledStartAt: timestamp.optional(),
    scheduledEndAt: timestamp.optional(),
    plannedMessages: plannedMessages.optional(),
    acknowledgedWarnings,
  })
  .strict();

export const IncidentPatchSchema = withAtLeastOne(
  z
    .object({
      version,
      title: text.optional(),
      body: text.optional(),
      status: authorableStatus.optional(),
      impact: z.enum(OVERALL_IMPACTS).optional(),
      components: components.optional(),
      classification: z.enum(INCIDENT_CLASSIFICATIONS).optional(),
      scheduledStartAt: timestamp.optional(),
      scheduledEndAt: timestamp.optional(),
      plannedMessages: plannedMessages.optional(),
      acknowledgedWarnings,
    })
    .strict(),
  ['version', 'acknowledgedWarnings']
);

export const IncidentPublishSchema = z.object({ version, acknowledgedWarnings }).strict();

export const IncidentUpdateCreateSchema = z
  .object({
    version,
    status: z.enum(['investigating', 'identified', 'monitoring', 'scheduled']),
    body: text,
    impact: z.enum(OVERALL_IMPACTS).optional(),
    components: components.optional(),
    scheduledEndAt: timestamp.optional(),
    acknowledgedWarnings,
  })
  .strict();

export const IncidentUpdateCorrectSchema = z
  .object({ version, updateId: z.string().min(1).max(80), body: text, acknowledgedWarnings })
  .strict();

export const IncidentResolveSchema = z
  .object({ version, body: text, outcome: z.enum(['completed', 'cancelled']).optional(), acknowledgedWarnings })
  .strict();

export const IncidentReopenSchema = z
  .object({ version, body: text, status: authorableStatus.optional(), acknowledgedWarnings })
  .strict();

export const IncidentNoteSchema = z.object({ body: z.string().trim().min(1).max(4_000) }).strict();

export const IncidentPostmortemSchema = withAtLeastOne(
  z.object({ version, url: z.string().max(2_048).optional(), body: text.optional(), acknowledgedWarnings }).strict(),
  ['version', 'acknowledgedWarnings']
);

export const IncidentRetractSchema = z.object({ version, reason: AdminActionReasonSchema }).strict();

const hysteresis = z
  .object({ fail: z.number().int().min(1).max(10), recover: z.number().int().min(1).max(10) })
  .strict();

export const ComponentPatchSchema = withAtLeastOne(
  z
    .object({
      version,
      reason: AdminActionReasonSchema,
      name: z.string().min(1).max(500).optional(),
      description: z.string().max(1_000).optional(),
      order: z.number().int().min(0).max(100_000).optional(),
      visibility: z.enum(COMPONENT_VISIBILITIES).optional(),
      publicSlug: slug.optional(),
      hysteresis: hysteresis.optional(),
      acknowledgedWarnings,
    })
    .strict(),
  ['version', 'reason', 'acknowledgedWarnings']
);

export const MAX_PIN_MINUTES = 7 * 24 * 60;
export const MAX_SUPPRESSION_MINUTES = 24 * 60;

export const ComponentOverrideSchema = z
  .object({
    version,
    kind: z.enum(['pin', 'suppress']),
    state: z.enum(COMPONENT_STATES).optional(),
    durationMinutes: z.number().int().min(1).max(MAX_PIN_MINUTES),
    reason: AdminActionReasonSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.kind === 'pin' && !value.state) {
      ctx.addIssue({ code: 'custom', path: ['state'], message: 'A pin needs the state to hold' });
    }
    if (value.kind === 'suppress' && value.state) {
      ctx.addIssue({ code: 'custom', path: ['state'], message: 'A suppression has no state' });
    }
    if (value.kind === 'suppress' && value.durationMinutes > MAX_SUPPRESSION_MINUTES) {
      ctx.addIssue({ code: 'custom', path: ['durationMinutes'], message: 'A suppression lasts at most 24 hours' });
    }
  });

export const ComponentOverrideClearSchema = z.object({ version, reason: AdminActionReasonSchema }).strict();

export const MAX_CORRECTION_SPAN_MS = 7 * 24 * 60 * 60 * 1000;

export const HistoryCorrectionSchema = z
  .object({
    version,
    from: timestamp,
    to: timestamp,
    treatAs: z.literal('unknown').default('unknown'),
    reason: AdminActionReasonSchema,
  })
  .strict()
  .refine(value => value.from < value.to, { path: ['to'], message: 'The range must end after it starts' })
  .refine(value => value.to.getTime() - value.from.getTime() <= MAX_CORRECTION_SPAN_MS, {
    path: ['to'],
    message: 'A correction covers at most 7 days',
  });
