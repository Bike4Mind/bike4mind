import { createHash } from 'node:crypto';
import type { Request } from 'express';
import {
  BadRequestError,
  NotFoundError,
  assertFullAdmin,
  hasAdminPermission,
  type AuditTarget,
} from '@bike4mind/common';
import {
  PUBLIC_INCIDENT_ID_PATTERN,
  PUBLIC_SLUG_PATTERN,
  STATUS_STEP_UP_WINDOW_MS,
  classifyLink,
  validatePublicText,
  type IncidentClassification,
  type PublicTextField,
  type StatusIncidentDoc,
} from '@bike4mind/common/status';
import { StatusComponent, StatusProduct } from '@bike4mind/database';
import { productIntervalKey } from '@bike4mind/server-utils/status/ecosystem';
import { createStatusEnvironment } from '@bike4mind/server-utils/status/environment';
import {
  publishNow,
  type IncidentComponentInput,
  type PublishNowResult,
} from '@bike4mind/server-utils/status/incidents';
import { requireStepUp } from '@server/auth/stepUp';

export type StatusRequest = Request;

/** Public-output writes accept a step-up for an hour; the stamp is the same one the 5-minute routes read. */
export const requireStatusStepUp = (req: StatusRequest): Promise<void> =>
  requireStepUp(req, { windowMs: STATUS_STEP_UP_WINDOW_MS });

export const canManageStatus = (req: StatusRequest): boolean => hasAdminPermission(req.user, 'status:manage');

/** The reads of a security-classified incident's drafts, notes and evidence are for status:manage and full admins. */
export const canSeeSecurityDetail = canManageStatus;

export const isSecurity = (doc: Pick<StatusIncidentDoc, 'classification'>): boolean =>
  doc.classification === 'security';

/** A write that changes public output: Full on a security-classified incident, then step-up. */
export async function authorizePublicWrite(req: StatusRequest, doc: Pick<StatusIncidentDoc, 'classification'>) {
  if (isSecurity(doc)) assertFullAdmin(req.user, 'change a security-classified incident');
  await requireStatusStepUp(req);
}

export const actorId = (req: StatusRequest): string => {
  if (!req.user) throw new Error('A status write requires an authenticated request');
  return req.user.id;
};

const pageConfig = () => createStatusEnvironment().page();

interface CheckedText {
  text: string;
  /** Warning codes the author acknowledged, for the audit entry. */
  acknowledged: string[];
}

/** Hard errors and unacknowledged warnings answer 400 with the issues, so the editor can show and re-submit. */
export function checkPublicText(
  field: PublicTextField,
  input: string,
  options: { classification: IncidentClassification; acknowledged?: readonly string[] }
): CheckedText {
  const page = pageConfig();
  const result = validatePublicText(field, input, {
    linkHosts: page.linkHosts,
    supportEmail: page.supportEmail,
    classification: options.classification,
    acknowledged: options.acknowledged,
  });
  if (!result.ok) {
    throw new BadRequestError(result.errors[0]?.message ?? 'The text does not meet the public text policy', {
      code: 'status_text_invalid',
      field,
      issues: result.errors,
    });
  }
  if (result.unacknowledged.length > 0) {
    throw new BadRequestError('Acknowledge the text warnings to continue', {
      code: 'status_text_warnings',
      field,
      warnings: result.unacknowledged,
    });
  }
  const acknowledged = result.warnings.map(warning => warning.code);
  return { text: result.normalized, acknowledged };
}

/** A postmortem link is https and on the page's link allowlist, so it renders as a link rather than plain text. */
export const checkLinkAllowed = (url: string): string => {
  const page = pageConfig();
  const decision = classifyLink(url, { linkHosts: page.linkHosts, supportEmail: page.supportEmail });
  if (!decision.allowed || !decision.href.startsWith('https:')) {
    throw new BadRequestError('The link must be an https address on the status page link allowlist');
  }
  return decision.href;
};

export const sha256 = (value: string): { sha256: string; length: number } => ({
  sha256: createHash('sha256').update(value).digest('hex'),
  length: value.length,
});

/** Text of a security-classified incident is audited as an id-style hash, never as the text. */
export const auditText = (security: boolean, value: string): string | { sha256: string; length: number } =>
  security ? sha256(value) : value;

export const incidentTarget = (doc: Pick<StatusIncidentDoc, 'publicId' | 'title' | 'classification'>): AuditTarget => ({
  kind: 'statusIncident',
  id: doc.publicId,
  displayName: isSecurity(doc) ? doc.publicId : doc.title,
});

/** Component slugs to stored keys; an unknown or retired slug is a 400 so a typo never lists nothing. */
export async function resolveComponentSlugs(
  inputs: readonly { slug: string; impact: IncidentComponentInput['impact'] }[]
): Promise<IncidentComponentInput[]> {
  if (inputs.length === 0) return [];
  const rows = await StatusComponent.find({
    publicSlug: { $in: inputs.map(input => input.slug) },
    retiredAt: { $exists: false },
  })
    .select('key publicSlug')
    .lean<{ key: string; publicSlug: string }[]>();
  const keyBySlug = new Map(rows.map(row => [row.publicSlug, row.key]));
  return inputs.map(input => {
    const componentKey = keyBySlug.get(input.slug);
    if (!componentKey) throw new BadRequestError(`Unknown component: ${input.slug}`);
    return { componentKey, impact: input.impact };
  });
}

/** A product key has no slug an edit could send, so replacing a draft's components keeps the product ones. */
export async function replaceComponents(
  before: readonly IncidentComponentInput[],
  inputs: readonly { slug: string; impact: IncidentComponentInput['impact'] }[]
): Promise<IncidentComponentInput[]> {
  const prefix = productIntervalKey('');
  return [
    ...(await resolveComponentSlugs(inputs)),
    ...before
      .filter(c => c.componentKey.startsWith(prefix))
      .map(({ componentKey, impact }) => ({ componentKey, impact })),
  ];
}

/**
 * For audit entries and responses: the slug an admin recognises in place of the stored key. A product
 * auto-draft lists `product:<key>`, which reads as the product's name.
 */
export async function slugsForKeys(keys: readonly string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const unique = [...new Set(keys)];
  const prefix = productIntervalKey('');
  const productKeys = unique.filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  const [rows, products] = await Promise.all([
    StatusComponent.find({ key: { $in: unique } })
      .select('key publicSlug')
      .lean<{ key: string; publicSlug: string }[]>(),
    productKeys.length === 0
      ? Promise.resolve([])
      : StatusProduct.find({ key: { $in: productKeys } })
          .select('key name')
          .lean<{ key: string; name: string }[]>(),
  ]);
  return new Map([
    ...rows.map(row => [row.key, row.publicSlug] as const),
    ...products.map(product => [productIntervalKey(product.key), product.name] as const),
  ]);
}

export const describeComponents = (
  components: readonly IncidentComponentInput[],
  slugs: ReadonlyMap<string, string>
): { slug: string; impact: string }[] =>
  components.map(component => ({
    slug: slugs.get(component.componentKey) ?? component.componentKey,
    impact: component.impact,
  }));

/** Awaited before the response: the Lambda freezes once it is sent. The write is already stored, so a failure is reported, not thrown. */
export async function publishAfterWrite(): Promise<PublishNowResult> {
  try {
    return await publishNow();
  } catch {
    return { published: false, error: 'failed' };
  }
}

export const requireFound = <T>(value: T | null | undefined, message: string): T => {
  if (value === null || value === undefined) throw new NotFoundError(message);
  return value;
};

/** Drops the storage-only fields a lean document carries before it goes into a response. */
export function withoutStorageFields<T extends object>(doc: T): Omit<T, '_id' | '__v'> {
  const copy: Record<string, unknown> = { ...(doc as Record<string, unknown>) };
  delete copy._id;
  delete copy.__v;
  return copy as Omit<T, '_id' | '__v'>;
}

export const incidentIdOf = (query: unknown): string => {
  const id = typeof query === 'object' && query !== null ? (query as { id?: unknown }).id : undefined;
  if (typeof id !== 'string' || !PUBLIC_INCIDENT_ID_PATTERN.test(id)) throw new NotFoundError('Incident not found');
  return id;
};

export const productKeyOf = (query: unknown): string => {
  const key = typeof query === 'object' && query !== null ? (query as { key?: unknown }).key : undefined;
  if (typeof key !== 'string' || !PUBLIC_SLUG_PATTERN.test(key)) throw new NotFoundError('Product not found');
  return key;
};

export const slugOf = (query: unknown): string => {
  const slug = typeof query === 'object' && query !== null ? (query as { slug?: unknown }).slug : undefined;
  if (typeof slug !== 'string' || !PUBLIC_SLUG_PATTERN.test(slug)) throw new NotFoundError('Component not found');
  return slug;
};
