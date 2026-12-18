import type { z } from 'zod';
import { BadRequestError, ConflictError, NotFoundError, assertFullAdmin, type AuditChange } from '@bike4mind/common';
import type {
  ProductMonitoring,
  StatusProductDoc,
  StatusProductDomainDoc,
  StatusProductSiteDoc,
} from '@bike4mind/common/status';
import {
  OAuthClientModel,
  SideAppAlertState,
  StatusProbeResult,
  StatusProduct,
  StatusComponent,
  StatusRunState,
  STATUS_RUN_STATE_ID,
  withTransaction,
  type IStatusProbeResultDoc,
} from '@bike4mind/database';
import { productIntervalKey } from '@bike4mind/server-utils/status/ecosystem';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { createStatusEnvironment } from '@bike4mind/server-utils/status/environment';
import { canCheckStatusDomains, checkStatusDomain } from '@bike4mind/server-utils/status/statusDomains';
import type {
  ProductCreateSchema,
  ProductEgressSchema,
  ProductPatchSchema,
  ProductPublishSchema,
  ProductVersionReasonSchema,
} from './schemas';
import {
  actorId,
  canManageStatus,
  checkPublicText,
  requireFound,
  requireStatusStepUp,
  sha256,
  slugsForKeys,
  withoutStorageFields,
  type StatusRequest,
} from './shared';

type Input<S extends z.ZodType> = z.output<S>;
type SiteInput = Input<typeof ProductCreateSchema>['sites'][number];

const MONGO_DUPLICATE_KEY = 11000;
/** Monitoring that sends probe traffic to the product itself, so it cannot run before egress is set. */
const PROBES_THE_PRODUCT: readonly ProductMonitoring[] = ['contract', 'static'];
const PATCH_FIELDS = [
  'publicSlug',
  'name',
  'description',
  'homepageUrl',
  'order',
  'hosting',
  'monitoring',
  'dependsOn',
  'sites',
  'ownerIds',
  'linkedClientId',
  'contactEmail',
  'internalNotes',
] as const;

/**
 * Contact and ownership fields are audited as hashes to keep personal data out of a long-lived
 * append-only log; `productView` still shows them to any status reader. Egress is hashed for the
 * stronger reason that `productView` hides it from a reader without `status:manage`.
 */
const hashed = (value: unknown) => (value == null ? null : sha256(JSON.stringify(value)));
const AUDITED_AS_HASH: readonly string[] = ['ownerIds', 'contactEmail', 'internalNotes'];

const productTarget = (doc: Pick<StatusProductDoc, 'key' | 'name'>) => ({
  kind: 'statusProduct' as const,
  id: doc.key,
  displayName: doc.name,
});

const needsEgress = (doc: Pick<StatusProductDoc, 'hosting' | 'monitoring' | 'egress'>): boolean =>
  doc.hosting === 'external' && PROBES_THE_PRODUCT.includes(doc.monitoring) && !doc.egress;

/** A hub derived product takes its state only from dependsOn (deriveProductState, server-utils status/ecosystem.ts). */
const lacksDependency = (doc: Pick<StatusProductDoc, 'hosting' | 'monitoring' | 'dependsOn'>): boolean =>
  doc.hosting === 'hub' && doc.monitoring === 'derived' && (doc.dependsOn ?? []).length === 0;

const dependencyRequired = () =>
  new BadRequestError('A derived product needs at least one component it runs on', {
    code: 'status_product_dependency_required',
  });

/** Egress is shown to those who can manage the status page; a support reader sees the rest. */
function productView(req: StatusRequest, doc: StatusProductDoc) {
  const visible = { ...withoutStorageFields(doc), version: doc.version ?? 1 };
  if (canManageStatus(req)) return visible;
  const { egress: _egress, ...rest } = visible;
  return rest;
}

async function loadByKey(key: string): Promise<StatusProductDoc> {
  return requireFound(await StatusProduct.findOne({ key }).lean<StatusProductDoc>(), 'Product not found');
}

const staleProduct = (req: StatusRequest, current: StatusProductDoc) =>
  new ConflictError('The product changed since it was loaded', { current: productView(req, current) });

async function loadForWrite(req: StatusRequest, key: string, version: number): Promise<StatusProductDoc> {
  const doc = await loadByKey(key);
  if ((doc.version ?? 1) !== version) throw staleProduct(req, doc);
  return doc;
}

const refuseRetired = (doc: StatusProductDoc) => {
  if (doc.retiredAt) throw new BadRequestError('A retired product cannot be changed');
};

/** Bumps the version only if nobody wrote since this caller read; a document stored without one counts as 1. */
async function bumpVersion(
  req: StatusRequest,
  product: StatusProductDoc,
  update: Record<string, unknown>
): Promise<StatusProductDoc> {
  const current = product.version ?? 1;
  const after = await StatusProduct.findOneAndUpdate(
    {
      key: product.key,
      version: current === 1 ? { $in: [1, null] } : current,
      retiredAt: { $exists: false },
    },
    { ...update, $set: { ...(update.$set as object | undefined), version: current + 1 } },
    { returnDocument: 'after', runValidators: true }
  ).lean<StatusProductDoc>();
  if (after) return after;
  throw staleProduct(req, await loadByKey(product.key).catch(() => product));
}

function duplicateAsConflict(error: unknown): unknown {
  if ((error as { code?: number }).code === MONGO_DUPLICATE_KEY) {
    return new ConflictError('Another product already uses this key or public slug');
  }
  return error;
}

/** Component public slugs to stored keys; an unknown or retired slug is a 400. */
async function resolveDependencies(slugs: readonly string[]): Promise<string[]> {
  if (slugs.length === 0) return [];
  const unique = [...new Set(slugs)];
  const rows = await StatusComponent.find({ publicSlug: { $in: unique }, retiredAt: { $exists: false } })
    .select('key publicSlug')
    .lean<{ key: string; publicSlug: string }[]>();
  const keyBySlug = new Map(rows.map(row => [row.publicSlug, row.key]));
  return unique.map(slug => {
    const key = keyBySlug.get(slug);
    if (!key) throw new BadRequestError(`Unknown component: ${slug}`);
    return key;
  });
}

interface ProductText {
  name?: string;
  description?: string;
  sites?: SiteInput[];
  acknowledged: string[];
}

/** Name, description and site names reach the public ecosystem files, so they meet the public text policy. */
function checkProductText(
  input: { name?: string; description?: string; sites?: SiteInput[] },
  acknowledged: readonly string[] | undefined
): ProductText {
  const options = { classification: 'standard' as const, acknowledged };
  const codes: string[] = [];
  const label = (value: string) => {
    const checked = checkPublicText('label', value, options);
    codes.push(...checked.acknowledged);
    return checked.text;
  };
  const result: ProductText = { acknowledged: codes };
  if (input.name !== undefined) result.name = label(input.name);
  if (input.description) {
    const checked = checkPublicText('componentDescription', input.description, options);
    codes.push(...checked.acknowledged);
    result.description = checked.text;
  }
  if (input.sites) result.sites = input.sites.map(site => ({ ...site, name: label(site.name) }));
  return result;
}

/** A site keeps the time it was first retired; `retired: false` brings it back. */
function storedSites(
  inputs: readonly SiteInput[],
  existing: readonly StatusProductSiteDoc[],
  now: Date
): StatusProductSiteDoc[] {
  const previous = new Map(existing.map(site => [site.key, site]));
  return inputs.map(({ retired, ...site }) => {
    const retiredAt = retired ? (previous.get(site.key)?.retiredAt ?? now) : undefined;
    return { ...site, ...(retiredAt ? { retiredAt } : {}) };
  });
}

/**
 * Hosts in `hosts` are live; a stored host left out keeps its record with `removedAt`, so the tick
 * keeps checking it and retirement can refuse while it still redirects. A removed host whose last
 * check after removal no longer redirected is dropped.
 */
function storedDomains(
  hosts: readonly string[],
  existing: readonly StatusProductDomainDoc[],
  now: Date
): StatusProductDomainDoc[] {
  const previous = new Map(existing.map(domain => [domain.host, domain]));
  const live = hosts.map(host => {
    const { removedAt: _removedAt, ...kept } = previous.get(host) ?? { host, addedAt: now };
    return kept;
  });
  const listed = new Set(hosts);
  const removed = existing
    .filter(domain => !listed.has(domain.host))
    .map(domain => ({ ...domain, removedAt: domain.removedAt ?? now }))
    .filter(domain => !(domain.lastCheck && domain.lastCheck.at > domain.removedAt && !domain.lastCheck.redirectsHere));
  return [...live, ...removed];
}

const liveHosts = (domains: readonly StatusProductDomainDoc[] | undefined) =>
  (domains ?? []).filter(domain => !domain.removedAt).map(domain => domain.host);
const removedHosts = (domains: readonly StatusProductDomainDoc[] | undefined) =>
  (domains ?? []).filter(domain => domain.removedAt).map(domain => domain.host);

/** Retiring while a host still sends visitors to the product's page would strand them, so each must be taken down first. */
async function refuseRedirectingDomains(doc: StatusProductDoc): Promise<void> {
  const listed = liveHosts(doc.statusDomains);
  if (listed.length > 0) {
    throw new BadRequestError('Remove the status domains of this product before retiring it', {
      code: 'status_product_domains_listed',
      hosts: listed,
    });
  }
  const removed = removedHosts(doc.statusDomains);
  if (removed.length === 0) return;
  const environment = createStatusEnvironment();
  const statusPage = environment.page().statusPageUrl;
  if (!canCheckStatusDomains(statusPage)) return;
  const { vendorFetch } = environment.probes();
  const checks = await Promise.all(
    removed.map(host =>
      checkStatusDomain(host, doc.publicSlug, { fetch: vendorFetch, statusPage }).catch(error => {
        if (error instanceof TypeError) return null;
        throw error;
      })
    )
  );
  const redirecting = removed.filter((_, index) => checks[index]?.redirectsHere);
  if (redirecting.length > 0) {
    throw new BadRequestError('A removed status domain still redirects to this product; take it down first', {
      code: 'status_product_domain_redirecting',
      hosts: redirecting,
    });
  }
}

const emptyAsUnset = (value: string | undefined) => (value === '' ? undefined : value);

/** An unknown client id is a 400, so a typo never links a product to nothing. */
async function checkLinkedClient(clientId: string | undefined): Promise<string | undefined> {
  const id = emptyAsUnset(clientId);
  if (id && !(await OAuthClientModel.exists({ clientId: id }))) {
    throw new BadRequestError(`Unknown connected app: ${id}`);
  }
  return id;
}

/** Open health alerts of the linked connected app: raised from its sign-in traffic, not from probes. */
async function openClientAlerts(clientId: string | undefined) {
  if (!clientId) return [];
  const alerts = await SideAppAlertState.find({ scope: clientId, open: true })
    .sort({ openedAt: -1 })
    .lean<{ _id: unknown; rule: string; openedAt: Date; lastNotifiedAt?: Date }[]>();
  return alerts.map(alert => ({
    id: String(alert._id),
    rule: alert.rule,
    openedAt: alert.openedAt,
    lastNotifiedAt: alert.lastNotifiedAt ?? null,
  }));
}

function resultView(result: IStatusProbeResultDoc | null) {
  return result
    ? {
        at: result.at,
        tier: result.tier,
        outcome: result.outcome,
        latencyMs: result.latencyMs ?? null,
        statusCode: result.statusCode ?? null,
        errorClass: result.errorClass ?? null,
        errorDetail: result.errorDetail ?? null,
      }
    : null;
}

const PROBED_PRODUCT_MODES: readonly string[] = ['contract', 'static', 'alias'];

/**
 * The newest stored result of each live site's probes and, for a probed product, of its own
 * `product:<key>` check, and when the status tick last finished.
 */
async function lastCheck(product: StatusProductDoc) {
  const probes = product.sites
    .filter(site => !site.retiredAt)
    .flatMap(site => site.probeKeys.map(probeKey => ({ siteKey: site.key, probeKey })));
  const productProbeKey = PROBED_PRODUCT_MODES.includes(product.monitoring) ? productIntervalKey(product.key) : null;
  const newest = (probeKey: string) =>
    StatusProbeResult.findOne({ probeKey }).sort({ at: -1 }).lean<IStatusProbeResultDoc>();
  const [runState, results, productResult] = await Promise.all([
    StatusRunState.findOne({ _id: STATUS_RUN_STATE_ID }).select('lastFinishedAt').lean<{ lastFinishedAt?: Date }>(),
    Promise.all(probes.map(({ probeKey }) => newest(probeKey))),
    productProbeKey ? newest(productProbeKey) : null,
  ]);
  return {
    tickFinishedAt: runState?.lastFinishedAt ?? null,
    product: productProbeKey ? { probeKey: productProbeKey, result: resultView(productResult) } : null,
    results: probes.map(({ siteKey, probeKey }, index) => ({ siteKey, probeKey, result: resultView(results[index]) })),
  };
}

export async function listProducts(req: StatusRequest) {
  const products = await StatusProduct.find({}).sort({ order: 1, key: 1 }).lean<StatusProductDoc[]>();
  const slugs = await slugsForKeys(products.flatMap(product => product.dependsOn));
  return {
    products: products.map(product => ({
      ...productView(req, product),
      dependsOnSlugs: product.dependsOn.map(key => slugs.get(key) ?? null),
    })),
  };
}

export async function getProductDetail(req: StatusRequest, key: string) {
  const product = await loadByKey(key);
  const [slugs, alerts, check] = await Promise.all([
    slugsForKeys(product.dependsOn),
    openClientAlerts(product.linkedClientId),
    lastCheck(product),
  ]);
  return {
    product: productView(req, product),
    dependsOn: product.dependsOn.map(componentKey => ({ componentKey, slug: slugs.get(componentKey) ?? null })),
    openAlerts: alerts,
    lastCheck: check,
  };
}

/** A new product is always pending: it reaches no public file until it is published. */
export async function createProduct(req: StatusRequest, input: Input<typeof ProductCreateSchema>) {
  const text = checkProductText(input, input.acknowledgedWarnings);
  const dependsOn = await resolveDependencies(input.dependsOn);
  if (lacksDependency({ hosting: input.hosting, monitoring: input.monitoring, dependsOn })) throw dependencyRequired();
  const linkedClientId = await checkLinkedClient(input.linkedClientId);
  const now = new Date();
  try {
    const created = await withTransaction(async () => {
      const [doc] = await StatusProduct.create([
        {
          key: input.key,
          publicSlug: input.publicSlug,
          name: text.name,
          description: text.description,
          homepageUrl: input.homepageUrl,
          order: input.order,
          lifecycle: 'pending',
          hosting: input.hosting,
          monitoring: input.monitoring,
          dependsOn,
          sites: storedSites(text.sites ?? [], [], now),
          ...(input.statusDomains.length > 0 ? { statusDomains: storedDomains(input.statusDomains, [], now) } : {}),
          ownerIds: [...new Set(input.ownerIds)],
          linkedClientId,
          contactEmail: emptyAsUnset(input.contactEmail),
          internalNotes: emptyAsUnset(input.internalNotes),
          version: 1,
          createdBy: actorId(req),
        },
      ]);
      const stored = doc.toObject() as unknown as StatusProductDoc;
      await recordAdminActionFromRequest(req, {
        action: 'status.product.created',
        target: productTarget(stored),
        summary: `Created pending product ${stored.publicSlug}`,
        details: { hosting: stored.hosting, monitoring: stored.monitoring, acknowledgedWarnings: text.acknowledged },
      });
      return stored;
    });
    return { product: productView(req, created) };
  } catch (error) {
    throw duplicateAsConflict(error);
  }
}

export async function patchProduct(req: StatusRequest, key: string, input: Input<typeof ProductPatchSchema>) {
  const { version, reason, acknowledgedWarnings, ...fields } = input;
  const before = await loadForWrite(req, key, version);
  refuseRetired(before);
  const text = checkProductText(fields, acknowledgedWarnings);

  const next: Partial<Record<(typeof PATCH_FIELDS)[number], unknown>> = {};
  if (fields.name !== undefined) next.name = text.name;
  if (fields.description !== undefined) next.description = text.description;
  if (fields.homepageUrl !== undefined) next.homepageUrl = emptyAsUnset(fields.homepageUrl);
  if (fields.contactEmail !== undefined) next.contactEmail = emptyAsUnset(fields.contactEmail);
  if (fields.internalNotes !== undefined) next.internalNotes = emptyAsUnset(fields.internalNotes);
  if (fields.ownerIds !== undefined) next.ownerIds = [...new Set(fields.ownerIds)];
  if (fields.linkedClientId !== undefined) next.linkedClientId = await checkLinkedClient(fields.linkedClientId);
  if (fields.dependsOn !== undefined) next.dependsOn = await resolveDependencies(fields.dependsOn);
  if (text.sites) next.sites = storedSites(text.sites, before.sites, new Date());
  for (const field of ['publicSlug', 'order', 'hosting', 'monitoring'] as const) {
    if (fields[field] !== undefined) next[field] = fields[field];
  }

  const changes: AuditChange[] = [];
  const set: Record<string, unknown> = {};
  const unset: Record<string, ''> = {};
  for (const field of PATCH_FIELDS) {
    if (!(field in next)) continue;
    const to = next[field];
    if (JSON.stringify(before[field] ?? null) === JSON.stringify(to ?? null)) continue;
    changes.push(
      AUDITED_AS_HASH.includes(field)
        ? { field, before: hashed(before[field]), after: hashed(to) }
        : { field, before: before[field] ?? null, after: to ?? null }
    );
    if (to === undefined) unset[field] = '';
    else set[field] = to;
  }
  if (fields.statusDomains !== undefined) {
    const domains = storedDomains(fields.statusDomains, before.statusDomains ?? [], new Date());
    const from = liveHosts(before.statusDomains);
    const to = liveHosts(domains);
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      changes.push({ field: 'statusDomains', before: from, after: to });
      set.statusDomains = domains;
    }
  }
  if (changes.length === 0) return { product: productView(req, before) };

  const effective = { ...before, ...(set as Partial<StatusProductDoc>) };
  if (lacksDependency(effective)) throw dependencyRequired();
  const published = before.lifecycle === 'published';
  if (published) {
    if (needsEgress(effective)) {
      throw new BadRequestError('This monitoring needs egress settings, which only a full administrator sets', {
        code: 'status_product_egress_required',
      });
    }
    await requireStatusStepUp(req);
  }
  try {
    const after = await withTransaction(async () => {
      const written = await bumpVersion(req, before, {
        ...(Object.keys(set).length > 0 ? { $set: set } : {}),
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      });
      await recordAdminActionFromRequest(req, {
        action: 'status.product.edited',
        target: productTarget(written),
        summary: `Edited product ${written.publicSlug}`,
        reason,
        changes,
        details: { lifecycle: written.lifecycle, acknowledgedWarnings: text.acknowledged },
      });
      return written;
    });
    return { product: productView(req, after) };
  } catch (error) {
    throw duplicateAsConflict(error);
  }
}

/** Where probe traffic for the product may go. Full admin only, on top of the route's own check. */
export async function setProductEgress(req: StatusRequest, key: string, input: Input<typeof ProductEgressSchema>) {
  assertFullAdmin(req.user, 'set the egress of a status product');
  const before = await loadForWrite(req, key, input.version);
  refuseRetired(before);
  const egress = {
    checkUrl: input.checkUrl,
    allowedHosts: [...new Set(input.allowedHosts)],
    ...(input.credentialRef ? { credentialRef: input.credentialRef } : {}),
  };
  const previous = before.egress
    ? {
        checkUrl: before.egress.checkUrl,
        allowedHosts: before.egress.allowedHosts,
        ...(before.egress.credentialRef ? { credentialRef: before.egress.credentialRef } : {}),
      }
    : null;
  if (JSON.stringify(previous) === JSON.stringify(egress)) return { product: productView(req, before) };

  await requireStatusStepUp(req);
  const after = await withTransaction(async () => {
    const written = await bumpVersion(req, before, { $set: { egress } });
    await recordAdminActionFromRequest(req, {
      action: 'status.product.egress_set',
      target: productTarget(written),
      summary: `Set the egress of product ${written.publicSlug}`,
      reason: input.reason,
      changes: [{ field: 'egress', before: hashed(previous), after: hashed(egress) }],
    });
    return written;
  });
  return { product: productView(req, after) };
}

export async function clearProductEgress(
  req: StatusRequest,
  key: string,
  input: Input<typeof ProductVersionReasonSchema>
) {
  assertFullAdmin(req.user, 'clear the egress of a status product');
  const before = await loadForWrite(req, key, input.version);
  refuseRetired(before);
  if (!before.egress) throw new NotFoundError('The product has no egress settings');
  if (before.lifecycle === 'published' && needsEgress({ ...before, egress: undefined })) {
    throw new BadRequestError('A published product with this monitoring needs its egress settings');
  }
  await requireStatusStepUp(req);
  const after = await withTransaction(async () => {
    const written = await bumpVersion(req, before, { $unset: { egress: '' } });
    await recordAdminActionFromRequest(req, {
      action: 'status.product.egress_cleared',
      target: productTarget(written),
      summary: `Cleared the egress of product ${written.publicSlug}`,
      reason: input.reason,
      changes: [{ field: 'egress', before: hashed(before.egress), after: null }],
    });
    return written;
  });
  return { product: productView(req, after) };
}

export async function publishProduct(req: StatusRequest, key: string, input: Input<typeof ProductPublishSchema>) {
  const before = await loadForWrite(req, key, input.version);
  refuseRetired(before);
  if (before.lifecycle === 'published') throw new BadRequestError('The product is already published');
  // Catalog sync can retire a component after the product was saved; deriveProductState skips retired ones.
  const liveDependencies = await StatusComponent.find({
    key: { $in: before.dependsOn ?? [] },
    retiredAt: { $exists: false },
  }).distinct('key');
  if (lacksDependency({ ...before, dependsOn: liveDependencies })) throw dependencyRequired();
  if (needsEgress(before)) {
    throw new BadRequestError('A full administrator must set the egress settings before this product is published', {
      code: 'status_product_egress_required',
    });
  }
  await requireStatusStepUp(req);
  const after = await withTransaction(async () => {
    const written = await bumpVersion(req, before, { $set: { lifecycle: 'published', publishedAt: new Date() } });
    await recordAdminActionFromRequest(req, {
      action: 'status.product.published',
      target: productTarget(written),
      summary: `Published product ${written.publicSlug}`,
      changes: [{ field: 'lifecycle', before: before.lifecycle, after: written.lifecycle }],
    });
    return written;
  });
  return { product: productView(req, after) };
}

/** Retirement is final and keeps the record, so its key and slug stay taken. */
export async function retireProduct(req: StatusRequest, key: string, input: Input<typeof ProductVersionReasonSchema>) {
  const before = await loadForWrite(req, key, input.version);
  refuseRetired(before);
  await refuseRedirectingDomains(before);
  if (before.lifecycle === 'published') await requireStatusStepUp(req);
  const after = await withTransaction(async () => {
    const written = await bumpVersion(req, before, { $set: { retiredAt: new Date() } });
    await recordAdminActionFromRequest(req, {
      action: 'status.product.retired',
      target: productTarget(written),
      summary: `Retired product ${written.publicSlug}`,
      reason: input.reason,
      details: { lifecycle: written.lifecycle },
    });
    return written;
  });
  return { product: productView(req, after) };
}
