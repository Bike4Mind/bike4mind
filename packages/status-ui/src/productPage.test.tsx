import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusPage } from './StatusPage';
import { NO_DEPENDENCIES_TEXT } from './components/ProductPage';
import {
  NOW,
  ecosystemProduct,
  fakeSource,
  head,
  incidentsIndex,
  minutesAgo,
  minutesFromNow,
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

const PRODUCT = 'ecosystem/products/example-app.json';
const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();

const files = (extra: FakeFiles = {}, hub: Partial<ReturnType<typeof summary>> = {}): FakeFiles => ({
  'summary.json': summary(hub),
  'incidents.json': incidentsIndex(),
  'uptime.json': uptimeFile(okDays()),
  [PRODUCT]: ecosystemProduct(),
  ...extra,
});

const open = async (input: FakeFiles, slug = 'example-app') => {
  const fake = fakeSource(input);
  render(
    <StatusPage
      dataSource={fake.source}
      route={{ name: 'product', slug }}
      permalinkBase="https://app.example.com/status"
    />
  );
  await screen.findByRole('status');
  return fake;
};

describe('product page', () => {
  it('shows the product, its dependency state, the badge and the feeds', async () => {
    await open(files());
    const page = await screen.findByTestId('status-product-page');
    expect(screen.getByRole('heading', { name: 'Example App' })).toBeInTheDocument();
    expect(screen.getByTestId('status-product-dependency-chat').textContent).toContain('Operational');
    expect(screen.queryByTestId('status-product-delayed')).toBeNull();
    expect(screen.getByTestId('status-product-badge')).toHaveAttribute(
      'src',
      '/api/status/ecosystem/badges/example-app.svg'
    );
    expect(screen.getByRole('link', { name: 'Atom' })).toHaveAttribute(
      'href',
      '/api/status/ecosystem/products/example-app.atom'
    );
    expect(page.textContent).not.toContain('Upstream');
  });

  it('stays live at the stale threshold and reads delayed one second past it', async () => {
    const product = (seconds: number) => ({ ...ecosystemProduct(), generatedAt: secondsAgo(seconds) });
    await open(files({ [PRODUCT]: product(240) }));
    await screen.findByTestId('status-product-page');
    expect(screen.queryByTestId('status-product-delayed')).toBeNull();
    document.body.innerHTML = '';
    await open(files({ [PRODUCT]: product(241) }));
    expect((await screen.findByTestId('status-product-delayed')).textContent).toContain('Live status delayed');
  });

  it('shows unknown past the hard-stale threshold', async () => {
    await open(files({ [PRODUCT]: { ...ecosystemProduct(), generatedAt: secondsAgo(901) } }));
    const note = await screen.findByTestId('status-product-delayed');
    expect(note.textContent).toContain('more than 15 minutes');
    expect(screen.getByTestId('status-product-page').textContent).toContain('Unknown');
  });

  it('labels an active incident on a dependency as upstream and links it', async () => {
    await open(files({}, { activeIncidents: [head()] }));
    const label = await screen.findByTestId('status-product-upstream-k3v9q2m7xa');
    expect(label.textContent).toContain('Upstream incident on Chat');
    expect(screen.getByRole('link', { name: /^Upstream incident on Chat/ })).toHaveAttribute(
      'href',
      '/incidents/k3v9q2m7xa'
    );
  });

  it('labels maintenance on a dependency as upstream maintenance', async () => {
    await open(
      files(
        {},
        {
          activeIncidents: [
            head({
              kind: 'maintenance',
              status: 'scheduled',
              scheduledStartAt: minutesAgo(10),
              scheduledEndAt: minutesFromNow(50),
            }),
          ],
        }
      )
    );
    expect((await screen.findByTestId('status-product-upstream-k3v9q2m7xa')).textContent).toContain(
      'Upstream maintenance on Chat'
    );
  });

  it('skips a dependency the hub does not list', async () => {
    await open(files({ [PRODUCT]: ecosystemProduct({ dependsOn: ['gone-component'] }) }));
    expect(await screen.findByText(NO_DEPENDENCIES_TEXT)).toBeInTheDocument();
  });

  it('answers not found for an unpublished product and never fetches an invalid slug', async () => {
    await open(files({ [PRODUCT]: undefined }));
    expect(await screen.findByRole('heading', { name: 'Product not found' })).toBeInTheDocument();
    document.body.innerHTML = '';
    const { calls } = await open(files(), 'Bad_Slug');
    expect(screen.getByRole('heading', { name: 'Product not found' })).toBeInTheDocument();
    expect(calls.some(call => call.startsWith('ecosystem/products/'))).toBe(false);
  });
});
