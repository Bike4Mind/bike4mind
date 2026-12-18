import { z } from 'zod';
import { isHttpsUrl } from './linkPolicy';
import { MAX_PRODUCT_DEPENDENCIES, MAX_PRODUCT_SITES } from './registry';
import type { PublicSchemaMode } from './schemas.public';
import { DISPLAY_STATES } from './stateOrder';
import { PUBLIC_SLUG_PATTERN, STATUS_SCHEMA_VERSION, TEXT_LIMITS } from './types';

/** Same as status-kit's check name rule, so every name a conforming endpoint sends passes. */
export const PRODUCT_CHECK_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const MAX_PRODUCT_CHECKS = 100;

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CalendarTimestampSchema = z.iso.datetime();

/** Same strict/lenient split as schemas.public.ts. */
function buildEcosystemSchemas(mode: PublicSchemaMode) {
  const obj = <S extends z.ZodRawShape>(shape: S): z.ZodObject<S, z.core.$strict> =>
    (mode === 'strict' ? z.strictObject(shape) : z.object(shape)) as unknown as z.ZodObject<S, z.core.$strict>;

  const timestamp = z
    .string()
    .regex(ISO_TIMESTAMP)
    .refine(value => CalendarTimestampSchema.safeParse(value).success, 'must be a real calendar time');
  const slug = z.string().regex(PUBLIC_SLUG_PATTERN);
  const name = z.string().min(1).max(TEXT_LIMITS.title);
  const httpsUrl = z.string().max(2048).refine(isHttpsUrl, 'must be an https URL');
  const count = z.number().int().nonnegative();
  const state = z.enum(DISPLAY_STATES);
  const order = z.number().int();
  // Optional in lenient so a file published before these fields existed still parses until the next tick.
  const threshold = mode === 'strict' ? z.number().int().positive() : z.number().int().positive().optional();

  const site = obj({ slug, name, url: httpsUrl, order, state });
  const checks = z.array(obj({ name: z.string().regex(PRODUCT_CHECK_NAME_PATTERN), state })).max(MAX_PRODUCT_CHECKS);

  const product = obj({
    slug,
    name,
    description: z.string().max(TEXT_LIMITS.componentDescription).nullable(),
    url: httpsUrl.nullable(),
    order,
    state,
    dependsOn: z.array(slug).max(MAX_PRODUCT_DEPENDENCIES),
    sites: z.array(site).max(MAX_PRODUCT_SITES),
    // Files written before child checks existed have none.
    checks: mode === 'strict' ? checks : checks.default([]),
  });

  const index = obj({
    schemaVersion: z.literal(STATUS_SCHEMA_VERSION),
    seq: count,
    generatedAt: timestamp,
    staleAfterSeconds: threshold,
    hardStaleAfterSeconds: threshold,
    products: z.array(obj({ slug, name, order, state, url: httpsUrl.nullable(), siteCount: count })),
  });

  const productSummary = obj({
    schemaVersion: z.literal(STATUS_SCHEMA_VERSION),
    seq: count,
    generatedAt: timestamp,
    staleAfterSeconds: threshold,
    hardStaleAfterSeconds: threshold,
    product,
  });

  return { index, productSummary };
}

const strict = buildEcosystemSchemas('strict');
const lenient = buildEcosystemSchemas('lenient');

export const PublicEcosystemIndexSchema = strict.index;
export const PublicEcosystemProductSchema = strict.productSummary;
export const LenientPublicEcosystemIndexSchema = lenient.index;
export const LenientPublicEcosystemProductSchema = lenient.productSummary;

export type PublicEcosystemIndex = z.output<typeof PublicEcosystemIndexSchema>;
export type PublicEcosystemIndexRow = PublicEcosystemIndex['products'][number];
export type PublicEcosystemProduct = z.output<typeof PublicEcosystemProductSchema>;

export const STRICT_ECOSYSTEM_SCHEMAS = {
  index: PublicEcosystemIndexSchema,
  product: PublicEcosystemProductSchema,
} as const;

/**
 * Checked in on purpose, like PUBLIC_SNAPSHOT_KEY_PATHS: a new public ecosystem field means editing
 * this list in the same change.
 */
export const ECOSYSTEM_KEY_PATHS: readonly string[] = [
  'index.generatedAt',
  'index.hardStaleAfterSeconds',
  'index.products',
  'index.products[].name',
  'index.products[].order',
  'index.products[].siteCount',
  'index.products[].slug',
  'index.products[].state',
  'index.products[].url',
  'index.schemaVersion',
  'index.seq',
  'index.staleAfterSeconds',
  'product.generatedAt',
  'product.hardStaleAfterSeconds',
  'product.product',
  'product.product.checks',
  'product.product.checks[].name',
  'product.product.checks[].state',
  'product.product.dependsOn',
  'product.product.description',
  'product.product.name',
  'product.product.order',
  'product.product.sites',
  'product.product.sites[].name',
  'product.product.sites[].order',
  'product.product.sites[].slug',
  'product.product.sites[].state',
  'product.product.sites[].url',
  'product.product.slug',
  'product.product.state',
  'product.product.url',
  'product.schemaVersion',
  'product.seq',
  'product.staleAfterSeconds',
];
