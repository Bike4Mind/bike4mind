import { isIP } from 'node:net';
import { z } from 'zod';
import { AdminActionReasonSchema } from '@bike4mind/common';
import {
  COMPONENT_IMPACTS,
  COMPONENT_STATES,
  COMPONENT_VISIBILITIES,
  INCIDENT_CLASSIFICATIONS,
  INCIDENT_KINDS,
  MAX_PRODUCT_DEPENDENCIES,
  MAX_PRODUCT_SITES,
  MAX_PRODUCT_STATUS_DOMAINS,
  OVERALL_IMPACTS,
  PRODUCT_HOSTING,
  PRODUCT_MONITORING,
  PUBLIC_INCIDENT_ID_PATTERN,
  PUBLIC_SLUG_PATTERN,
  isHttpsUrl,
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

const hasNoCredentials = (value: string) => {
  try {
    const url = new URL(value);
    return url.username === '' && url.password === '';
  } catch {
    return false;
  }
};
const httpsUrl = z
  .string()
  .max(2_048)
  .refine(isHttpsUrl, 'Must be an https address')
  .refine(hasNoCredentials, 'Must not contain a user name or password');
const objectId = z.string().regex(/^[a-f0-9]{24}$/, 'Not a valid id');
const hostName = z
  .string()
  .max(253)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/,
    'Must be a lowercase host name'
  )
  .refine(
    value => isIP(value) === 0 && !/^\d+$/.test(value.split('.').pop() ?? ''),
    'Must be a host name, not an IP address'
  );
const order = z.number().int().min(0).max(100_000);
const productName = z.string().min(1).max(500);
/** An empty string clears an optional text field on PATCH. */
const clearable = <T extends z.ZodType>(schema: T) => z.union([z.literal(''), schema]);

const productSites = z
  .array(
    z
      .object({
        key: slug,
        publicSlug: slug,
        name: productName,
        url: httpsUrl,
        order,
        probeKeys: z.array(z.string().min(1).max(120)).max(20).default([]),
        retired: z.boolean().optional(),
      })
      .strict()
  )
  .max(MAX_PRODUCT_SITES)
  .superRefine((sites, ctx) => {
    for (const field of ['key', 'publicSlug'] as const) {
      const seen = new Set<string>();
      sites.forEach((site, index) => {
        if (seen.has(site[field])) {
          ctx.addIssue({ code: 'custom', path: [index, field], message: `Each site needs its own ${field}` });
        }
        seen.add(site[field]);
      });
    }
  });

/** Component public slugs; stored as the components' internal keys. */
const dependsOn = z.array(slug).max(MAX_PRODUCT_DEPENDENCIES);
const ownerIds = z.array(objectId).max(20);
/** An OAuth client id; the server checks a client with this id exists. */
const linkedClientId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/, 'Must be a connected app client id');
const contactEmail = z.email().max(320);
const internalNotes = z.string().max(4_000);
const productDescription = z.string().max(1_000);
/** The live status domains; a stored host left out is marked removed, not dropped. */
const statusDomains = z
  .array(hostName)
  .max(MAX_PRODUCT_STATUS_DOMAINS)
  .refine(hosts => new Set(hosts).size === hosts.length, 'Each status domain must be listed once');

/** Egress is not accepted here: only a full admin sets it, through the egress route. */
export const ProductCreateSchema = z
  .object({
    key: slug,
    publicSlug: slug,
    name: productName,
    description: productDescription.optional(),
    homepageUrl: httpsUrl.optional(),
    order: order.default(0),
    hosting: z.enum(PRODUCT_HOSTING),
    monitoring: z.enum(PRODUCT_MONITORING),
    dependsOn: dependsOn.default([]),
    sites: productSites.default([]),
    statusDomains: statusDomains.default([]),
    ownerIds: ownerIds.default([]),
    linkedClientId: linkedClientId.optional(),
    contactEmail: contactEmail.optional(),
    internalNotes: internalNotes.optional(),
    acknowledgedWarnings,
  })
  .strict();

export const ProductPatchSchema = withAtLeastOne(
  z
    .object({
      version,
      reason: AdminActionReasonSchema,
      publicSlug: slug.optional(),
      name: productName.optional(),
      description: productDescription.optional(),
      homepageUrl: clearable(httpsUrl).optional(),
      order: order.optional(),
      hosting: z.enum(PRODUCT_HOSTING).optional(),
      monitoring: z.enum(PRODUCT_MONITORING).optional(),
      dependsOn: dependsOn.optional(),
      sites: productSites.optional(),
      statusDomains: statusDomains.optional(),
      ownerIds: ownerIds.optional(),
      linkedClientId: clearable(linkedClientId).optional(),
      contactEmail: clearable(contactEmail).optional(),
      internalNotes: internalNotes.optional(),
      acknowledgedWarnings,
    })
    .strict(),
  ['version', 'reason', 'acknowledgedWarnings']
);

export const ProductEgressSchema = z
  .object({
    version,
    reason: AdminActionReasonSchema,
    checkUrl: httpsUrl,
    allowedHosts: z.array(hostName).min(1).max(20),
    /** The name of a stored secret, never the secret itself. */
    credentialRef: z
      .string()
      .regex(/^[A-Za-z0-9_./-]{1,128}$/)
      .optional(),
  })
  .strict()
  .refine(
    value => {
      try {
        return value.allowedHosts.includes(new URL(value.checkUrl).hostname);
      } catch {
        return false;
      }
    },
    { path: ['allowedHosts'], message: 'The allowed hosts must include the check address host' }
  );

export const ProductPublishSchema = z.object({ version }).strict();

export const ProductVersionReasonSchema = z.object({ version, reason: AdminActionReasonSchema }).strict();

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
