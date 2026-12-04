// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketingApi, MarketingProduct, MarketingState } from '@shared/marketing';
import type { ProductionSummary, ProductionsApi, ProductionsResult } from '@shared/productions';
import { StudioProductions } from './StudioProductions';

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const NOW = '2026-11-20T10:00:00.000Z';
const PRODUCT_ID = 'a1b2c3d4e5f6';
const HASH = 'e'.repeat(64);
const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });

const summary = (id: string, title: string, needsReview: boolean): ProductionSummary => ({
  id,
  title,
  template: 'product_story',
  updatedAt: NOW,
  ...(needsReview ? { review: { status: 'needs_review' as const } } : {}),
});

const product = (overrides: Partial<MarketingProduct> = {}): MarketingProduct => ({
  id: PRODUCT_ID,
  root: '/work/acme-notes',
  name: 'Acme Notes',
  enabled: true,
  status: 'ready',
  nextRunAt: '2026-11-20T14:00:00.000Z',
  draftsWaiting: 3,
  draftsToday: 0,
  maxDraftsPerDay: 2,
  setupErrors: [],
  ...overrides,
});

const marketingState = (overrides: Partial<MarketingState> = {}): MarketingState => ({
  experimentEnabled: true,
  products: [product()],
  activeRun: null,
  ...overrides,
});

function fakeProductionsApi() {
  return {
    list: vi.fn(async (request: { review?: string }) =>
      ok(
        request.review
          ? { items: [summary('b'.repeat(24), 'Draft one', true)], nextSkip: null }
          : {
              items: [summary('b'.repeat(24), 'Draft one', true), summary('c'.repeat(24), 'Hand made', false)],
              nextSkip: null,
            }
      )
    ),
  };
}

function fakeMarketing(state: MarketingState, overrides: Partial<MarketingApi> = {}) {
  return {
    state: vi.fn(async () => state),
    setExperimentEnabled: vi.fn(async () => state),
    setProductEnabled: vi.fn(async () => state),
    startSetup: vi.fn(async () => ({ sessionId: 's1' })),
    commandsFor: vi.fn(),
    approveCommands: vi.fn(async () => state),
    makePosts: vi.fn(async () => ({ ok: true as const })),
    redo: vi.fn(),
    decide: vi.fn(),
    onState: vi.fn(() => () => undefined),
    ...overrides,
  };
}

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  (window as unknown as { b4m: unknown }).b4m = {
    auth: { getState: async () => null, onStateChanged: () => () => undefined },
  };
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(
  api: ReturnType<typeof fakeProductionsApi>,
  marketing?: ReturnType<typeof fakeMarketing>,
  extra: { openBrandFile?: () => Promise<{ ok: true }>; onOpenSession?: (id: string) => void } = {}
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <StudioProductions
          api={api as unknown as ProductionsApi}
          marketing={marketing as unknown as MarketingApi | undefined}
          {...extra}
        />
      </CssVarsProvider>
    )
  );
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const el = (testId: string) => {
  const found = find(testId);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};
const click = (testId: string) => act(async () => el(testId).click());

describe('StudioProductions with product marketing', () => {
  it('renders exactly as today when the experiment is off', async () => {
    await mount(fakeProductionsApi());
    expect(find('studio-products-strip')).toBeNull();
    expect(find('studio-productions-new-menu')).toBeNull();
    expect(find('studio-productions-needs-review-filter')).toBeNull();
    expect(find('studio-productions-list')).not.toBeNull();
  });

  it('shows each product with drafts waiting and next run', async () => {
    await mount(fakeProductionsApi(), fakeMarketing(marketingState()));
    const row = el(`studio-products-row-${PRODUCT_ID}`);
    expect(row.textContent).toContain('Acme Notes');
    expect(row.textContent).toContain('3 drafts waiting');
    expect(row.textContent).toContain('Next run');
    expect(row.textContent).toContain('No runs yet');
    expect(find('studio-productions-new-menu')).not.toBeNull();
  });

  it('disables Make posts while a run is active', async () => {
    const state = marketingState({ activeRun: { productId: PRODUCT_ID, sessionId: 's9', startedAt: NOW } });
    await mount(fakeProductionsApi(), fakeMarketing(state));
    expect(el(`studio-products-make-posts-${PRODUCT_ID}`).hasAttribute('disabled')).toBe(true);
  });

  it('disables Make posts at the daily cap and calls makePosts otherwise', async () => {
    const capped = marketingState({ products: [product({ draftsToday: 2 })] });
    await mount(fakeProductionsApi(), fakeMarketing(capped));
    expect(el(`studio-products-make-posts-${PRODUCT_ID}`).hasAttribute('disabled')).toBe(true);
    act(() => root?.unmount());
    host?.remove();

    const marketing = fakeMarketing(marketingState());
    await mount(fakeProductionsApi(), marketing);
    await click(`studio-products-make-posts-${PRODUCT_ID}`);
    expect(marketing.makePosts).toHaveBeenCalledWith({ productId: PRODUCT_ID });
  });

  it('shows the exact commands before approving them, and sends back the hash it showed', async () => {
    const state = marketingState({
      products: [
        product({
          status: 'commands-unapproved',
          pendingApproval: {
            runsOutsideSandbox: true,
            hash: HASH,
            commands: {
              install: 'npm ci',
              start: 'npm run dev -- --port 4100',
              seed: 'npm run seed',
              toolchain: ['ffmpeg -version'],
            },
          },
        }),
      ],
    });
    const marketing = fakeMarketing(state);
    await mount(fakeProductionsApi(), marketing);
    await click(`studio-products-review-commands-${PRODUCT_ID}`);
    const dialog = el('studio-products-commands-dialog');
    const lines = [...dialog.querySelectorAll('[data-testid="studio-products-command-line"]')].map(
      node => node.textContent
    );
    expect(lines).toEqual(['npm ci', 'npm run dev -- --port 4100', 'npm run seed', 'ffmpeg -version']);
    expect(dialog.textContent).toContain('These commands run on your computer outside the sandbox when a run starts.');
    await click('studio-products-commands-approve-btn');
    expect(marketing.approveCommands).toHaveBeenCalledWith({ productId: PRODUCT_ID, hash: HASH });
  });

  it('shows the refusal and reloads the state when the commands changed', async () => {
    const state = marketingState({
      products: [
        product({
          status: 'commands-changed',
          pendingApproval: { runsOutsideSandbox: true, hash: HASH, commands: { start: 'a', seed: 'b', toolchain: [] } },
        }),
      ],
    });
    const marketing = fakeMarketing(state, {
      approveCommands: vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'marketing:approve-commands': Error: The commands changed. Review them again."
        );
      }),
    });
    await mount(fakeProductionsApi(), marketing);
    await click(`studio-products-review-commands-${PRODUCT_ID}`);
    await click('studio-products-commands-approve-btn');
    expect(el('studio-products-commands-error').textContent).toBe('The commands changed. Review them again.');
    expect(marketing.state).toHaveBeenCalledTimes(2);
  });

  it('filters the list to drafts awaiting review from the server, with its count', async () => {
    const api = fakeProductionsApi();
    await mount(api, fakeMarketing(marketingState()));
    expect(el('studio-productions-needs-review-filter').textContent).toContain('Needs review (1)');
    expect(el('studio-productions-list').textContent).toContain('Hand made');
    await click('studio-productions-needs-review-filter');
    expect(api.list).toHaveBeenLastCalledWith({ review: 'needs_review' });
    expect(el('studio-productions-list').textContent).toContain('Draft one');
    expect(el('studio-productions-list').textContent).not.toContain('Hand made');
    expect(find('studio-products-strip')).not.toBeNull();
  });

  it('starts setup and opens the session', async () => {
    const marketing = fakeMarketing(marketingState({ products: [product({ status: 'needs-setup' })] }));
    const onOpenSession = vi.fn();
    await mount(fakeProductionsApi(), marketing, { onOpenSession });
    await click(`studio-products-setup-${PRODUCT_ID}`);
    expect(marketing.startSetup).toHaveBeenCalledWith({ productId: PRODUCT_ID });
    expect(onOpenSession).toHaveBeenCalledWith('s1');
  });

  it('opens the brand file through the open-in-editor call', async () => {
    const openBrandFile = vi.fn(async () => ({ ok: true as const }));
    await mount(fakeProductionsApi(), fakeMarketing(marketingState()), { openBrandFile });
    await click(`studio-products-edit-brand-${PRODUCT_ID}`);
    expect(openBrandFile).toHaveBeenCalledWith('/work/acme-notes/.bike4mind/marketing/brand.md');
  });

  it('runs "From your product" for an enabled, approved product with a note', async () => {
    const marketing = fakeMarketing(
      marketingState({
        products: [product(), product({ id: 'f'.repeat(12), name: 'Other', status: 'paused', enabled: false })],
      })
    );
    await mount(fakeProductionsApi(), marketing);
    await click('studio-productions-new-menu');
    await click('studio-productions-from-product-item');
    const note = el('studio-productions-from-product-note').querySelector('textarea');
    expect(note?.getAttribute('maxlength')).toBe('500');
    await click('studio-productions-from-product-run-btn');
    expect(marketing.makePosts).toHaveBeenCalledWith({ productId: PRODUCT_ID });
  });
});
