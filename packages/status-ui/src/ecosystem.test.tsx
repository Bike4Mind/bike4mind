import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusPage } from './StatusPage';
import { createFetchDataSource } from './dataSource';
import { SITES_UNAVAILABLE_TEXT } from './components/Ecosystem';
import {
  NOW,
  ecosystemIndex,
  ecosystemProduct,
  ecosystemRow,
  fakeSource,
  incidentsIndex,
  minutesAgo,
  okDays,
  summary,
  uptimeFile,
  type FakeFiles,
} from './__fixtures__/data';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const hub = (extra: Partial<ReturnType<typeof summary>> = {}): FakeFiles => ({
  'summary.json': summary(extra),
  'incidents.json': incidentsIndex(),
  'uptime.json': uptimeFile(okDays()),
});

const page = async (files: FakeFiles) => {
  const fake = fakeSource(files);
  const view = render(<StatusPage dataSource={fake.source} permalinkBase="https://app.example.com/status" />);
  await screen.findByRole('status');
  return { ...view, ...fake };
};

const withProduct = (extra: FakeFiles = {}): FakeFiles => ({
  ...hub(),
  'ecosystem/index.json': ecosystemIndex([ecosystemRow()]),
  'ecosystem/products/example-app.json': ecosystemProduct(),
  ...extra,
});

const expand = async (slug = 'example-app') => {
  fireEvent.click(await screen.findByTestId(`status-ecosystem-toggle-${slug}`));
};

describe('ecosystem section', () => {
  it('shows a published product collapsed, without loading its sites', async () => {
    const { calls } = await page(withProduct());
    const row = await screen.findByTestId('status-ecosystem-product-example-app');
    expect(screen.getByRole('heading', { name: 'Ecosystem' })).toBeInTheDocument();
    expect(row.textContent).toContain('Example App');
    expect(row.textContent).toContain('2 sites');
    expect(row.textContent).toContain('Operational');
    expect(screen.getByTestId('status-ecosystem-toggle-example-app')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('status-ecosystem-panel-example-app')).not.toBeVisible();
    expect(calls).not.toContain('ecosystem/products/example-app.json');
    expect(screen.getByRole('link', { name: 'Example App status page' })).toHaveAttribute(
      'href',
      '/products/example-app'
    );
  });

  it('expands to the product sites with their states', async () => {
    const { calls } = await page(withProduct());
    await expand();
    expect(screen.getByTestId('status-ecosystem-toggle-example-app')).toHaveAttribute('aria-expanded', 'true');
    const web = await screen.findByTestId('status-ecosystem-site-example-app-web');
    const docs = screen.getByTestId('status-ecosystem-site-example-app-docs-site');
    expect(web.textContent).toContain('Web app');
    expect(web.textContent).toContain('Operational');
    expect(docs.textContent).toContain('Docs');
    expect(docs.textContent).toContain('Degraded performance');
    expect(screen.getByText('A companion app.')).toBeInTheDocument();
    expect(screen.getByText('Runs on: Chat and AI responses')).toBeInTheDocument();
    expect(calls).toContain('ecosystem/products/example-app.json');
  });

  it('links only allowlisted hosts and shows the rest as text with their host', async () => {
    const { container } = await page(withProduct());
    await expand();
    await screen.findByTestId('status-ecosystem-site-example-app-web');
    const web = screen.getByRole('link', { name: 'Web app' });
    expect(web).toHaveAttribute('href', 'https://app.example.com/web');
    expect(web).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    expect(screen.queryByRole('link', { name: 'Docs' })).toBeNull();
    expect(container.querySelector('a[href*="other.example.org"]')).toBeNull();
    expect(screen.getByText('(docs.other.example.org)')).toBeInTheDocument();
  });

  it('is hidden when the index is missing, empty or unreadable', async () => {
    for (const entry of [undefined, ecosystemIndex([]), { status: 200, body: '<html></html>' }, null]) {
      const { unmount } = await page({ ...hub(), 'ecosystem/index.json': entry });
      expect(screen.queryByTestId('status-ecosystem-section')).toBeNull();
      unmount();
    }
  });

  it('says the sites are unavailable when the product file fails', async () => {
    await page(withProduct({ 'ecosystem/products/example-app.json': { status: 503, body: '{}' } }));
    await expand();
    expect(await screen.findByText(SITES_UNAVAILABLE_TEXT)).toBeInTheDocument();
  });

  it('never renders fields the public schema does not name', async () => {
    const index = ecosystemIndex([{ ...ecosystemRow(), ownerIds: ['owner-secret'] } as never]);
    const product = ecosystemProduct();
    const leaky = {
      ...product,
      product: {
        ...product.product,
        internalNotes: 'internal-note-secret',
        contactEmail: 'owner@secret.example.net',
        egress: { checkUrl: 'https://egress.secret.example.net', allowedHosts: [] },
        sites: product.product.sites.map(site => ({ ...site, probeKeys: ['probe-secret'] })),
      },
    };
    const { container } = await page({
      ...hub(),
      'ecosystem/index.json': index,
      'ecosystem/products/example-app.json': leaky,
    });
    await expand();
    await screen.findByTestId('status-ecosystem-site-example-app-web');
    expect(container.textContent).not.toMatch(/secret/);
  });

  it('renders hostile names as text', async () => {
    const name = '<img src=x onerror=alert(1)>';
    const { container } = await page(
      withProduct({
        'ecosystem/index.json': ecosystemIndex([ecosystemRow({ name })]),
        'ecosystem/products/example-app.json': ecosystemProduct({
          name,
          sites: [{ slug: 'web', name, url: 'https://app.example.com/web', order: 0, state: 'operational' }],
        }),
      })
    );
    await expand();
    await screen.findByTestId('status-ecosystem-site-example-app-web');
    expect(container.textContent).toContain(name);
    expect(container.querySelector('img, [onerror]')).toBeNull();
  });

  it('leaves the hub headline alone whatever the products report', async () => {
    await page({
      ...hub(),
      'ecosystem/index.json': ecosystemIndex([ecosystemRow({ state: 'major_outage' })]),
    });
    await screen.findByTestId('status-ecosystem-product-example-app');
    expect(screen.getByRole('status').textContent).toContain('All systems operational');
  });

  it('marks a product last known when the index is stale and unknown when hard-stale', async () => {
    const stale = await page({
      ...hub(),
      'ecosystem/index.json': { ...ecosystemIndex([ecosystemRow()]), generatedAt: minutesAgo(10) },
    });
    const row = await screen.findByTestId('status-ecosystem-product-example-app');
    expect(row.textContent).toContain('Operational');
    expect(row.textContent).toMatch(/Last known state, as of /);
    stale.unmount();

    await page({
      ...hub(),
      'ecosystem/index.json': { ...ecosystemIndex([ecosystemRow()]), generatedAt: minutesAgo(20) },
    });
    const hard = await screen.findByTestId('status-ecosystem-product-example-app');
    expect(hard.textContent).toContain('Unknown');
    expect(hard.textContent).not.toContain('Operational');
  });

  it('shows sites as unknown when the product file is hard-stale', async () => {
    await page(
      withProduct({
        'ecosystem/products/example-app.json': { ...ecosystemProduct(), generatedAt: minutesAgo(20) },
      })
    );
    await expand();
    const web = await screen.findByTestId('status-ecosystem-site-example-app-web');
    expect(web.textContent).toContain('Unknown');
    expect(web.textContent).not.toContain('Operational');
  });

  it.each(
    (['index', 'product'] as const).flatMap(kind =>
      [
        { ageMs: -60_001, stale: true },
        { ageMs: -60_000, stale: false },
        { ageMs: 240_000, stale: false },
        { ageMs: 241_000, stale: true },
        { ageMs: 900_000, stale: true },
      ].map(boundary => ({ kind, ...boundary }))
    )
  )('uses the hub freshness boundaries for the $kind file at age $ageMs ms', async ({ kind, ageMs, stale }) => {
    const generatedAt = new Date(NOW.getTime() - ageMs).toISOString();
    await page(
      withProduct(
        kind === 'index'
          ? { 'ecosystem/index.json': { ...ecosystemIndex([ecosystemRow()]), generatedAt } }
          : { 'ecosystem/products/example-app.json': { ...ecosystemProduct(), generatedAt } }
      )
    );
    if (kind === 'product') await expand();
    const row = await screen.findByTestId(
      kind === 'index' ? 'status-ecosystem-product-example-app' : 'status-ecosystem-site-example-app-web'
    );
    expect(row.textContent).toContain('Operational');
    const note = screen.queryByText(/Last known state, as of /);
    if (stale) expect(note).toBeInTheDocument();
    else expect(note).toBeNull();
  });

  it.each([
    {
      label: 'the thresholds the file carries',
      thresholds: { staleAfterSeconds: 60, hardStaleAfterSeconds: 120 },
      staleSec: 61,
      hardSec: 121,
    },
    {
      label: 'the hub constants when the file carries none',
      thresholds: { staleAfterSeconds: undefined, hardStaleAfterSeconds: undefined },
      staleSec: 241,
      hardSec: 901,
    },
  ])('reads staleness from $label', async ({ thresholds, staleSec, hardSec }) => {
    const indexAged = (seconds: number) => ({
      ...ecosystemIndex([ecosystemRow()]),
      ...thresholds,
      generatedAt: new Date(NOW.getTime() - seconds * 1000).toISOString(),
    });
    const stale = await page({ ...hub(), 'ecosystem/index.json': indexAged(staleSec) });
    const row = await screen.findByTestId('status-ecosystem-product-example-app');
    expect(row.textContent).toContain('Operational');
    expect(screen.getByText(/Last known state, as of /)).toBeInTheDocument();
    stale.unmount();

    await page({ ...hub(), 'ecosystem/index.json': indexAged(hardSec) });
    const hard = await screen.findByTestId('status-ecosystem-product-example-app');
    expect(hard.textContent).toContain('Unknown');
  });

  it('is not shown off the overview route', async () => {
    const fake = fakeSource({ ...withProduct() });
    render(
      <StatusPage dataSource={fake.source} route={{ name: 'history' }} permalinkBase="https://app.example.com/status" />
    );
    await screen.findByRole('status');
    expect(screen.queryByTestId('status-ecosystem-section')).toBeNull();
    expect(fake.calls).not.toContain('ecosystem/index.json');
  });
});

describe('ecosystem file paths', () => {
  const respond = () => vi.fn(async () => new Response('{}', { status: 200 }));

  it('requests the index and product files under the base url', async () => {
    const fetchImpl = respond();
    const source = createFetchDataSource({ baseUrl: '/api/status', flatNames: true, fetchImpl });
    await source.fetchFile('ecosystem/index.json');
    await source.fetchFile('ecosystem/products/example-app.json');
    expect(fetchImpl.mock.calls.map(call => (call as unknown[])[0])).toEqual([
      '/api/status/ecosystem/index.json',
      '/api/status/ecosystem/products/example-app.json',
    ]);
  });

  it('refuses product paths that are not a public slug', async () => {
    const fetchImpl = respond();
    const source = createFetchDataSource({ baseUrl: '/api/status', fetchImpl });
    for (const path of [
      'ecosystem/products/../index.json',
      'ecosystem/products/Ab.json',
      'ecosystem/products/a/b.json',
      'ecosystem/other.json',
    ]) {
      expect(await source.fetchFile(path)).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
