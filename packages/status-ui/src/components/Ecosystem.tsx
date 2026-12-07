import { useEffect, useId, useState } from 'react';
import {
  ECOSYSTEM_INDEX_FILE,
  LenientPublicEcosystemIndexSchema,
  LenientPublicEcosystemProductSchema,
  classifyLink,
  ecosystemProductFile,
  type PublicEcosystemIndexRow,
  type PublicEcosystemProduct,
} from '@bike4mind/common/status';
import type { FileResponse, StatusDataSource } from '../dataSource';
import { StatePill } from './StatePill';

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
function useEcosystemFile<T>(source: StatusDataSource, path: string, schema: Parser<T>): Loaded<T> {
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

const bySortOrder = (a: { order: number; slug: string }, b: { order: number; slug: string }) =>
  a.order - b.order || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function PolicyLink({ url, label, linkHosts }: { url: string; label: string; linkHosts: readonly string[] }) {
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
}: {
  source: StatusDataSource;
  slug: string;
  names: ReadonlyMap<string, string>;
  linkHosts: readonly string[];
}) {
  const file = useEcosystemFile<PublicEcosystemProduct>(
    source,
    ecosystemProductFile(slug),
    LenientPublicEcosystemProductSchema
  );
  if (file.status === 'loading') return <p className="su-muted">Loading sites</p>;
  if (file.status !== 'ok') return <p className="su-muted">{SITES_UNAVAILABLE_TEXT}</p>;

  const product = file.data.product;
  const runsOn = product.dependsOn.flatMap(dependency => {
    const name = names.get(dependency);
    return name ? [name] : [];
  });
  const sites = [...product.sites].sort(bySortOrder);
  return (
    <>
      {product.description && <p className="su-muted">{product.description}</p>}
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
              data-state={site.state}
              data-testid={`status-ecosystem-site-${slug}-${site.slug}`}
            >
              <div className="su-row-head">
                <span className="su-row-name">
                  <PolicyLink url={site.url} label={site.name} linkHosts={linkHosts} />
                </span>
                <StatePill state={site.state} />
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
}: {
  source: StatusDataSource;
  row: PublicEcosystemIndexRow;
  names: ReadonlyMap<string, string>;
  linkHosts: readonly string[];
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <li className="su-row" data-state={row.state} data-testid={`status-ecosystem-product-${row.slug}`}>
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
        <StatePill state={row.state} />
      </div>
      <div id={panelId} hidden={!open} data-testid={`status-ecosystem-panel-${row.slug}`}>
        {open && <ProductDetail source={source} slug={row.slug} names={names} linkHosts={linkHosts} />}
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
}: {
  source: StatusDataSource;
  /** Hub component names by public slug, for a product's dependencies. */
  names: ReadonlyMap<string, string>;
  linkHosts: readonly string[];
}) {
  const index = useEcosystemFile(source, ECOSYSTEM_INDEX_FILE, LenientPublicEcosystemIndexSchema);
  if (index.status !== 'ok' || index.data.products.length === 0) return null;
  const products = [...index.data.products].sort(bySortOrder);
  return (
    <section className="su-section" aria-labelledby="su-ecosystem-title" data-testid="status-ecosystem-section">
      <h2 id="su-ecosystem-title">Ecosystem</h2>
      <ul className="su-rows">
        {products.map(row => (
          <ProductRow key={row.slug} source={source} row={row} names={names} linkHosts={linkHosts} />
        ))}
      </ul>
    </section>
  );
}
