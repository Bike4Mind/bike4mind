import type { DisplayState } from './stateOrder';

export const PRODUCT_LIFECYCLES = ['pending', 'published'] as const;
export type ProductLifecycle = (typeof PRODUCT_LIFECYCLES)[number];
/** `hub`: the product runs on this deployment and its row is derived from hub components. */
export const PRODUCT_HOSTING = ['hub', 'external'] as const;
export type ProductHosting = (typeof PRODUCT_HOSTING)[number];
export const PRODUCT_MONITORING = ['contract', 'static', 'alias', 'derived', 'manual'] as const;
export type ProductMonitoring = (typeof PRODUCT_MONITORING)[number];

export const MAX_PRODUCT_SITES = 20;
export const MAX_PRODUCT_DEPENDENCIES = 50;
export const MAX_PRODUCT_STATUS_DOMAINS = 10;

// Must stay in sync with StatusDomainFailure in @bike4mind/status-kit (STATUS_DOMAIN.md).
export const STATUS_DOMAIN_FAILURES = [
  'unreachable',
  'not_redirect',
  'wrong_target',
  'missing_marker',
  'wrong_product',
] as const;
export type StatusDomainFailureReason = (typeof STATUS_DOMAIN_FAILURES)[number];

/** Public file keys; kept apart from the hub files so the hub headline never reads them. */
export const ECOSYSTEM_INDEX_FILE = 'ecosystem/index.json';
export function ecosystemProductFile(slug: string): string {
  return `ecosystem/products/${slug}.json`;
}

export interface StatusProductSiteDoc {
  key: string;
  /** Unique within its product only. */
  publicSlug: string;
  name: string;
  url: string;
  order: number;
  probeKeys: string[];
  retiredAt?: Date;
}

export interface StatusDomainCheckDoc {
  at: Date;
  verified: boolean;
  reason?: StatusDomainFailureReason;
  detail?: string;
  /** The host still answers with the marker or a redirect to the status site, verified or not. */
  redirectsHere: boolean;
}

/** A host that redirects to the product's page on the status site; see STATUS_DOMAIN.md in status-kit. */
export interface StatusProductDomainDoc {
  host: string;
  addedAt: Date;
  /** Set when an admin removes it; the record stays so retirement can check the host stopped redirecting. */
  removedAt?: Date;
  lastCheck?: StatusDomainCheckDoc;
}

export interface StatusProductEgressDoc {
  checkUrl: string;
  allowedHosts: string[];
  credentialRef?: string;
}

export interface StatusProductDoc {
  key: string;
  publicSlug: string;
  name: string;
  description?: string;
  homepageUrl?: string;
  order: number;
  lifecycle: ProductLifecycle;
  hosting: ProductHosting;
  monitoring: ProductMonitoring;
  /** Internal keys of the hub components this product runs on. */
  dependsOn: string[];
  sites: StatusProductSiteDoc[];
  statusDomains?: StatusProductDomainDoc[];
  /** Where probe traffic for this product may go; only a full admin sets it. */
  egress?: StatusProductEgressDoc;
  ownerIds: string[];
  /** OAuth client id of the connected app this product signs in through; its health alerts show in the admin tab. */
  linkedClientId?: string;
  contactEmail?: string;
  internalNotes?: string;
  publishedAt?: Date;
  retiredAt?: Date;
  /** Optimistic-concurrency counter; a document stored without one reads as 1. */
  version?: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Everything the ecosystem projection needs about one product at publish time. */
export interface StatusProductRuntime {
  product: StatusProductDoc;
  automaticState: DisplayState;
  /** By site key; a site with no entry reads as unknown. */
  siteStates?: Readonly<Record<string, DisplayState>>;
  /** Child checks from the product's own status endpoint, as last read. */
  checks?: readonly { name: string; state: DisplayState }[];
}
