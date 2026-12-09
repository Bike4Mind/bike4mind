import { useEffect, useId, useState } from 'react';
import {
  ECOSYSTEM_INDEX_FILE,
  FUTURE_TOLERANCE_MS,
  LenientPublicEcosystemIndexSchema,
  LenientPublicEcosystemProductSchema,
  STATUS_HARD_STALE_AFTER_SECONDS,
  STATUS_STALE_AFTER_SECONDS,
  classifyLink,
  ecosystemProductFile,
  type DisplayState,
  type PublicEcosystemIndexRow,
  type PublicEcosystemProduct,
} from '@bike4mind/common/status';
import type { FileResponse, StatusDataSource } from '../dataSource';
import { formatWithUtc } from '../format';
import { StatePill } from './StatePill';
import { StatusLink } from './Link';

export const ECOSYSTEM_POLL_MS = 60_000;
export const SITES_UNAVAILABLE_TEXT = 'Site details are unavailable right now.';

interface Parser<T> {
  safeParse(input: unknown): { success: boolean; data?: T };
}

type Loaded<T> = { status: 'loading' } | { status: 'ok'; data: T } | { status: 'missing' } | { status: 'error' };

function parseResponse<T>(response: FileResponse | null, schema: Parser<T>): T | null {
  if (!response || response.status < 200 || response.status > 299) return null;
  let json: unknown;
  try {
    json = JSON.parse(response.body);
  } catch {
    return null;
  }
  // Lenient schemas: keys the public schema does not name are stripped, never rendered.
  const parsed = schema.safeParse(json);
  return parsed.success && parsed.data !== undefined ? parsed.data : null;
}

const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

/** Loads and polls one ecosystem file. These files are read apart from the hub store, so they never touch the headline. */
export function useEcosystemFile<T>(source: StatusDataSource, path: string, schema: Parser<T>): Loaded<T> {
  const [state, setState] = useState<Loaded<T>>({ status: 'loading' });

  useEffect(() => {
    setState({ status: 'loading' });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(() => void (isHidden() ? schedule() : load()), ECOSYSTEM_POLL_MS);
    };
    const load = async () => {
      const response = await source.fetchFile(path, controller.signal);
      if (controller.signal.aborted) return;
      const data = parseResponse(response, schema);
      if (data !== null) setState({ status: 'ok', data });
      else if (response?.status === 404) setState({ status: 'missing' });
      else setState(current => (current.status === 'ok' ? current : { status: 'error' }));
      schedule();
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [source, path, schema]);

  return state;
}

export type Freshness = 'fresh' | 'stale' | 'hard_stale';

interface FreshnessThresholds {
  staleAfterSeconds?: number;
  hardStaleAfterSeconds?: number;
}

/**
 * Reads the thresholds the file carries, falling back to the hub constants for a file published
 * before it carried them: a file the publisher stopped refreshing never stays green.
 */
export function freshnessOf(generatedAt: string, now: number, thresholds: FreshnessThresholds): Freshness {
  const staleAfter =
    thresholds.staleAfterSeconds !== undefined ? thresholds.staleAfterSeconds : STATUS_STALE_AFTER_SECONDS;
  const hardStaleAfter =
    thresholds.hardStaleAfterSeconds !== undefined ? thresholds.hardStaleAfterSeconds : STATUS_HARD_STALE_AFTER_SECONDS;
  const age = now - Date.parse(generatedAt);
  if (!Number.isFinite(age) || age > hardStaleAfter * 1000) return 'hard_stale';
  return age < -FUTURE_TOLERANCE_MS || age > staleAfter * 1000 ? 'stale' : 'fresh';
}

export const shownState = (state: DisplayState, freshness: Freshness): DisplayState =>
  freshness === 'hard_stale' ? 'unknown' : state;

function StaleNote({ freshness, generatedAt }: { freshness: Freshness; generatedAt: string }) {
  if (freshness !== 'stale') return null;
  return <p className="su-muted">Last known state, as of {formatWithUtc(generatedAt)}</p>;
}

export const bySortOrder = (a: { order: number; slug: string }, b: { order: number; slug: string }) =>
  a.order - b.order || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

export function PolicyLink({ url, label, linkHosts }: { url: string; label: string; linkHosts: readonly string[] }) {
  const decision = classifyLink(url, { linkHosts });
  if (decision.allowed) {
    return (
      <>
        <a href={decision.href} rel="noopener noreferrer nofollow" target="_blank">
          {label}
        </a>{' '}
        <span className="su-host">({decision.host})</span>
      </>
    );
  }
  const host = hostOf(url);
  return (
    <>
      {label}
      {host && <span className="su-host"> ({host})</span>}
    </>
  );
}

function ProductDetail({
  source,
  slug,
  names,
  linkHosts,
  now,
}: {
  source: StatusDataSource;
  slug: string;
  names: ReadonlyMap<string, string>;
  linkHosts: readonly string[];
  now: number;
}) {
  const file = useEcosystemFile<PublicEcosystemProduct>(
    source,
    ecosystemProductFile(slug),
    LenientPublicEcosystemProductSchema
  );
  if (file.status === 'loading') return <p className="su-muted">Loading sites</p>;
  if (file.status !== 'ok') return <p className="su-muted">{SITES_UNAVAILABLE_TEXT}</p>;

  const product = file.data.product;
  const freshness = freshnessOf(file.data.generatedAt, now, file.data);
  const runsOn = product.dependsOn.flatMap(dependency => {
    const name = names.get(dependency);
    return name ? [name] : [];
  });
  const sites = [...product.sites].sort(bySortOrder);
  return (
    <>
      {product.description && <p className="su-muted">{product.description}</p>}
      <StaleNote freshness={freshness} generatedAt={file.data.generatedAt} />
      {product.url && (
        <p className="su-muted">
          <PolicyLink url={product.url} label="Homepage" linkHosts={linkHosts} />
        </p>
      )}
      {runsOn.length > 0 && <p className="su-muted">Runs on: {runsOn.join(', ')}</p>}
      {sites.length === 0 ? (
        <p className="su-muted">No sites listed.</p>
      ) : (
        <ul className="su-children" aria-label={`${product.name} sites`}>
          {sites.map(site => (
            <li
              key={site.slug}
              className="su-row"
              data-state={shownState(site.state, freshness)}
              data-testid={`status-ecosystem-site-${slug}-${site.slug}`}
            >
              <div className="su-row-head">
                <span className="su-row-name">
                  <PolicyLink url={site.url} label={site.name} linkHosts={linkHosts} />
                </span>
                <StatePill state={shownState(site.state, freshness)} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ProductRow({
  source,
  row,
  names,
  linkHosts,
  now,
  freshness,
  generatedAt,
}: {
  source: StatusDataSource;
  row: PublicEcosystemIndexRow;
  names: ReadonlyMap<string, string>;
  linkHosts: readonly string[];
  now: number;
  freshness: Freshness;
  generatedAt: string;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const state = shownState(row.state, freshness);
  return (
    <li className="su-row" data-state={state} data-testid={`status-ecosystem-product-${row.slug}`}>
      <div className="su-row-head">
        <button
          type="button"
          className="su-disclosure"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen(value => !value)}
          data-testid={`status-ecosystem-toggle-${row.slug}`}
        >
          <span className="su-row-name">{row.name}</span>
          <span className="su-muted">
            {row.siteCount} {row.siteCount === 1 ? 'site' : 'sites'}
          </span>
        </button>
        <StatePill state={state} />
      </div>
      <StaleNote freshness={freshness} generatedAt={generatedAt} />
      <p className="su-muted">
        <StatusLink route={{ name: 'product', slug: row.slug }}>{row.name} status page</StatusLink>
      </p>
      <div id={panelId} hidden={!open} data-testid={`status-ecosystem-panel-${row.slug}`}>
        {open && <ProductDetail source={source} slug={row.slug} names={names} linkHosts={linkHosts} now={now} />}
      </div>
    </li>
  );
}

/**
 * Published products from ecosystem/index.json, collapsed; a product's sites load from its own file on
 * expand. Hidden when nothing is published or the index cannot be read.
 */
export function EcosystemSection({
  source,
  names,
  linkHosts,
  now,
}: {
  source: StatusDataSource;
  /** Hub component names by public slug, for a product's dependencies. */
  names: ReadonlyMap<string, string>;
  linkHosts: readonly string[];
  /** Server time, as the hub rows use it. */
  now: number;
}) {
  const index = useEcosystemFile(source, ECOSYSTEM_INDEX_FILE, LenientPublicEcosystemIndexSchema);
  if (index.status !== 'ok' || index.data.products.length === 0) return null;
  const products = [...index.data.products].sort(bySortOrder);
  const { generatedAt } = index.data;
  const freshness = freshnessOf(generatedAt, now, index.data);
  return (
    <section className="su-section" aria-labelledby="su-ecosystem-title" data-testid="status-ecosystem-section">
      <h2 id="su-ecosystem-title">Ecosystem</h2>
      <ul className="su-rows">
        {products.map(row => (
          <ProductRow
            key={row.slug}
            source={source}
            row={row}
            names={names}
            linkHosts={linkHosts}
            now={now}
            freshness={freshness}
            generatedAt={generatedAt}
          />
        ))}
      </ul>
    </section>
  );
}
