import {
  LenientPublicEcosystemProductSchema,
  PUBLIC_SLUG_PATTERN,
  STATUS_HARD_STALE_AFTER_SECONDS,
  ecosystemProductFile,
  type DisplayState,
  type MergedComponent,
  type MergedIncident,
  type PublicEcosystemProduct,
} from '@bike4mind/common/status';
import type { StatusDataSource } from '../dataSource';
import { formatWithUtc } from '../format';
import { PolicyLink, bySortOrder, freshnessOf, shownState, useEcosystemFile, type Freshness } from './Ecosystem';
import { NotFound } from './IncidentPage';
import { StatusLink } from './Link';
import { StatePill } from './StatePill';

export const PRODUCT_UNAVAILABLE_TEXT = 'Product status is unavailable right now.';
export const NO_DEPENDENCIES_TEXT = 'No public dependencies';

interface ProductPageProps {
  source: StatusDataSource;
  slug: string;
  /** The hub's merged components, which already honor pins, suppression and hard-stale. */
  components: readonly MergedComponent[];
  incidents: readonly MergedIncident[];
  linkHosts: readonly string[];
  now: number;
}

/** One product's page: its state, the hub components it depends on, and any upstream incident on them. */
export function ProductPage(props: ProductPageProps) {
  if (!PUBLIC_SLUG_PATTERN.test(props.slug)) return <NotFound what="Product" />;
  return <ProductView {...props} />;
}

function DelayNote({ freshness, file }: { freshness: Freshness; file: PublicEcosystemProduct }) {
  if (freshness === 'fresh') return null;
  const confirmed = formatWithUtc(file.generatedAt);
  if (freshness === 'stale') {
    return (
      <p className="su-muted" data-testid="status-product-delayed">
        Live status delayed, last confirmed {confirmed}
      </p>
    );
  }
  const minutes = Math.round((file.hardStaleAfterSeconds ?? STATUS_HARD_STALE_AFTER_SECONDS) / 60);
  return (
    <p className="su-muted" data-testid="status-product-delayed">
      No update for more than {minutes} minutes, so the current state is unknown. Last confirmed {confirmed}
    </p>
  );
}

function ProductView({ source, slug, components, incidents, linkHosts, now }: ProductPageProps) {
  const file = useEcosystemFile<PublicEcosystemProduct>(
    source,
    ecosystemProductFile(slug),
    LenientPublicEcosystemProductSchema
  );
  if (file.status === 'loading') return <p className="su-muted">Loading product status</p>;
  if (file.status === 'missing') return <NotFound what="Product" />;
  if (file.status === 'error') return <p className="su-muted">{PRODUCT_UNAVAILABLE_TEXT}</p>;

  const product = file.data.product;
  const freshness = freshnessOf(file.data.generatedAt, now, file.data);
  const hub = new Map<string, { name: string; state: DisplayState }>();
  for (const row of components) {
    hub.set(row.slug, { name: row.name, state: row.state });
    for (const child of row.children) hub.set(child.slug, { name: child.name, state: child.state });
  }
  const dependencies = product.dependsOn.flatMap(dependency => {
    const known = hub.get(dependency);
    return known ? [{ slug: dependency, ...known }] : [];
  });
  const dependsOn = new Set(dependencies.map(dependency => dependency.slug));
  const upstream = incidents.flatMap(incident => {
    if (!incident.active) return [];
    const hit = incident.components.find(component => dependsOn.has(component.slug));
    return hit ? [{ incident, name: hub.get(hit.slug)?.name ?? hit.slug }] : [];
  });
  const sites = [...product.sites].sort(bySortOrder);
  const state = shownState(product.state, freshness);

  return (
    <section className="su-section" aria-labelledby="su-product-title" data-testid="status-product-page">
      <div className="su-row-head">
        <h2 id="su-product-title">{product.name}</h2>
        <StatePill state={state} />
      </div>
      <DelayNote freshness={freshness} file={file.data} />
      {upstream.map(({ incident, name }) => (
        <p key={incident.id} data-testid={`status-product-upstream-${incident.id}`}>
          <StatusLink route={{ name: 'incident', id: incident.id }}>
            {incident.kind === 'maintenance' ? 'Upstream maintenance' : 'Upstream incident'} on {name}
          </StatusLink>
          : {incident.title}
        </p>
      ))}
      {product.description && <p className="su-muted">{product.description}</p>}
      {product.url && (
        <p className="su-muted">
          <PolicyLink url={product.url} label="Homepage" linkHosts={linkHosts} />
        </p>
      )}
      <h3>Dependencies</h3>
      {dependencies.length === 0 ? (
        <p className="su-muted">{NO_DEPENDENCIES_TEXT}</p>
      ) : (
        <ul className="su-rows" aria-label={`${product.name} dependencies`}>
          {dependencies.map(dependency => (
            <li
              key={dependency.slug}
              className="su-row"
              data-state={dependency.state}
              data-testid={`status-product-dependency-${dependency.slug}`}
            >
              <div className="su-row-head">
                <span className="su-row-name">{dependency.name}</span>
                <StatePill state={dependency.state} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {sites.length > 0 && (
        <>
          <h3>Sites</h3>
          <ul className="su-rows" aria-label={`${product.name} sites`}>
            {sites.map(site => (
              <li key={site.slug} className="su-row" data-state={shownState(site.state, freshness)}>
                <div className="su-row-head">
                  <span className="su-row-name">
                    <PolicyLink url={site.url} label={site.name} linkHosts={linkHosts} />
                  </span>
                  <StatePill state={shownState(site.state, freshness)} />
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <p className="su-muted">
        <img
          src={source.fileUrl(`ecosystem/badges/${product.slug}.svg`)}
          alt={`${product.name} status badge`}
          height={20}
          data-testid="status-product-badge"
        />
      </p>
      <p className="su-muted">
        Subscribe: <a href={source.fileUrl(`ecosystem/products/${product.slug}.atom`)}>Atom</a> or{' '}
        <a href={source.fileUrl(`ecosystem/products/${product.slug}.rss`)}>RSS</a>
      </p>
    </section>
  );
}
