// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketingApi, MarketingProduct, MarketingState } from '@shared/marketing';
import type {
  ProductionDetail,
  ProductionsEditingApi,
  ProductionSummary,
  ProductionsApi,
  ProductionsResult,
} from '@shared/productions';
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
    openBrandFile: vi.fn(async () => ({ ok: true as const })),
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
  extra: { onOpenSession?: (id: string) => void } = {}
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <StudioProductions
          api={api as unknown as ProductionsApi & ProductionsEditingApi}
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
    const state = marketingState({
      activeRun: { status: 'running', productId: PRODUCT_ID, sessionId: 's9', startedAt: NOW },
    });
    await mount(fakeProductionsApi(), fakeMarketing(state));
    expect(el(`studio-products-make-posts-${PRODUCT_ID}`).hasAttribute('disabled')).toBe(true);
  });

  it('shows a run that is still starting, with Make posts disabled', async () => {
    const state = marketingState({
      products: [product({ status: 'starting' })],
      activeRun: { status: 'starting', productId: PRODUCT_ID, startedAt: NOW },
    });
    await mount(fakeProductionsApi(), fakeMarketing(state));
    expect(el(`studio-products-status-${PRODUCT_ID}`).textContent).toBe('Starting...');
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
              url: 'http://localhost:4100',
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
    expect(lines).toEqual([
      'npm ci',
      'npm run dev -- --port 4100',
      "Opens http://localhost:4100 in the run's browser",
      'npm run seed',
      'ffmpeg -version',
    ]);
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

  it('opens the brand file through main', async () => {
    const marketing = fakeMarketing(marketingState());
    await mount(fakeProductionsApi(), marketing);
    await click(`studio-products-edit-brand-${PRODUCT_ID}`);
    expect(marketing.openBrandFile).toHaveBeenCalledWith({ productId: PRODUCT_ID });
  });

  it('shows why opening the brand file failed', async () => {
    const marketing = fakeMarketing(marketingState(), {
      openBrandFile: vi.fn(async () => ({ ok: false as const, message: 'This product has no brand file yet.' })),
    });
    await mount(fakeProductionsApi(), marketing);
    await click(`studio-products-edit-brand-${PRODUCT_ID}`);
    expect(el(`studio-products-error-${PRODUCT_ID}`).textContent).toBe('This product has no brand file yet.');
  });

  it('turns automatic runs off from the switch, and offers no switch before the commands are approved', async () => {
    const marketing = fakeMarketing(
      marketingState({
        products: [product(), product({ id: 'f'.repeat(12), name: 'Other', status: 'commands-unapproved' })],
      })
    );
    await mount(fakeProductionsApi(), marketing);
    expect(find(`studio-products-enabled-${'f'.repeat(12)}`)).toBeNull();
    await act(async () => el(`studio-products-enabled-${PRODUCT_ID}`).querySelector('input')?.click());
    expect(marketing.setProductEnabled).toHaveBeenCalledWith({ productId: PRODUCT_ID, enabled: false });
  });

  it('keeps the reason Make posts is off visible and linked to the button', async () => {
    const state = marketingState({ products: [product({ draftsToday: 2 })] });
    await mount(fakeProductionsApi(), fakeMarketing(state));
    const reason = el(`studio-products-make-posts-reason-${PRODUCT_ID}`);
    expect(reason.textContent).toContain('Daily limit reached');
    expect(el(`studio-products-make-posts-${PRODUCT_ID}`).getAttribute('aria-describedby')).toBe(reason.id);
  });

  it('reloads the lists when a state push changes the drafts waiting', async () => {
    let push: (state: MarketingState) => void = () => undefined;
    const marketing = fakeMarketing(marketingState(), {
      onState: vi.fn(listener => {
        push = listener;
        return () => undefined;
      }),
    });
    const api = fakeProductionsApi();
    await mount(api, marketing);
    const before = api.list.mock.calls.length;
    await act(async () => push(marketingState({ products: [product({ draftsWaiting: 4 })] })));
    const reloads = api.list.mock.calls.slice(before).map(([request]) => request);
    expect(reloads).toContainEqual({});
    expect(reloads).toContainEqual({ review: 'needs_review' });
  });

  it('shows Starting... on the pushed state while the click is still being answered', async () => {
    let push: (state: MarketingState) => void = () => undefined;
    const backingOff = marketingState({ products: [product({ status: 'backing-off' })] });
    const marketing = fakeMarketing(backingOff, {
      makePosts: vi.fn(() => new Promise<{ ok: true }>(() => undefined)),
      onState: vi.fn(listener => {
        push = listener;
        return () => undefined;
      }),
    });
    await mount(fakeProductionsApi(), marketing);
    expect(el(`studio-products-status-${PRODUCT_ID}`).textContent).toBe('Waiting after a failed run');

    await click(`studio-products-make-posts-${PRODUCT_ID}`);
    await act(async () =>
      push(
        marketingState({
          products: [product({ status: 'starting' })],
          activeRun: { status: 'starting', productId: PRODUCT_ID, startedAt: NOW },
        })
      )
    );

    expect(marketing.makePosts).toHaveBeenCalledTimes(1);
    expect(el(`studio-products-status-${PRODUCT_ID}`).textContent).toBe('Starting...');
  });

  it('holds the Products section with a placeholder until main answers', async () => {
    let answer: (state: MarketingState) => void = () => undefined;
    const marketing = fakeMarketing(marketingState(), {
      state: vi.fn(() => new Promise<MarketingState>(resolve => (answer = resolve))),
    });
    await mount(fakeProductionsApi(), marketing);
    expect(find('studio-products-loading')).not.toBeNull();
    expect(find('studio-products-strip')).toBeNull();
    await act(async () => answer(marketingState()));
    expect(find('studio-products-loading')).toBeNull();
    expect(find('studio-products-strip')).not.toBeNull();
  });

  it('offers a single New production control that opens the menu, with the manual create path', async () => {
    await mount(fakeProductionsApi(), fakeMarketing(marketingState()));
    expect(find('studio-productions-new-btn')).toBeNull();
    const labelled = [...document.querySelectorAll('button')].filter(button =>
      button.textContent?.includes('New production')
    );
    expect(labelled).toHaveLength(1);
    await click('studio-productions-new-menu');
    await click('studio-productions-new-by-hand-item');
    expect(find('studio-productions-create-title-input')).not.toBeNull();
  });

  it('keeps a pushed state over a slower reply to the first read', async () => {
    let answer: (state: MarketingState) => void = () => undefined;
    let push: (state: MarketingState) => void = () => undefined;
    const marketing = fakeMarketing(marketingState(), {
      state: vi.fn(() => new Promise<MarketingState>(resolve => (answer = resolve))),
      onState: vi.fn(listener => {
        push = listener;
        return () => undefined;
      }),
    });
    await mount(fakeProductionsApi(), marketing);
    await act(async () => push(marketingState({ products: [product({ name: 'Pushed' })] })));
    await act(async () => answer(marketingState({ products: [product({ name: 'Stale' })] })));
    expect(el(`studio-products-row-${PRODUCT_ID}`).textContent).toContain('Pushed');
  });

  describe('From your product', () => {
    const openDialog = async () => {
      await click('studio-productions-new-menu');
      await click('studio-productions-from-product-item');
    };

    it('offers only enabled, approved products and sends the note trimmed', async () => {
      const marketing = fakeMarketing(
        marketingState({
          products: [
            product(),
            product({ id: 'f'.repeat(12), name: 'Paused Product', status: 'paused', enabled: false }),
            product({ id: 'e'.repeat(12), name: 'Unapproved Product', status: 'commands-unapproved' }),
          ],
        })
      );
      await mount(fakeProductionsApi(), marketing);
      await openDialog();
      await act(async () =>
        el('studio-productions-from-product-select').querySelector<HTMLElement>('[role="combobox"]')?.click()
      );
      const options = [...document.querySelectorAll('[role="option"]')].map(node => node.textContent);
      expect(options).toEqual(['Acme Notes']);
      const note = el('studio-productions-from-product-note').querySelector('textarea');
      expect(note?.getAttribute('maxlength')).toBe('500');
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (note) {
          setter?.call(note, '  lead with sync  ');
          note.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await click('studio-productions-from-product-run-btn');
      expect(marketing.makePosts).toHaveBeenCalledWith({ productId: PRODUCT_ID, note: 'lead with sync' });
    });

    it('says no product is ready and disables Run now when none qualify', async () => {
      const marketing = fakeMarketing(marketingState({ products: [product({ status: 'needs-setup' })] }));
      await mount(fakeProductionsApi(), marketing);
      await openDialog();
      expect(el('studio-productions-from-product-dialog').textContent).toContain('No product is ready');
      expect(el('studio-productions-from-product-run-btn').hasAttribute('disabled')).toBe(true);
    });

    it('disables Run now with the reason while a run is active', async () => {
      const state = marketingState({
        activeRun: { status: 'running', productId: PRODUCT_ID, sessionId: 's9', startedAt: NOW },
      });
      const marketing = fakeMarketing(state);
      await mount(fakeProductionsApi(), marketing);
      await openDialog();
      expect(el('studio-productions-from-product-run-btn').hasAttribute('disabled')).toBe(true);
      expect(el('studio-productions-from-product-blocked').textContent).toContain('Another run is in progress');
    });
  });
  describe('a product story draft', () => {
    const DRAFT_ID = 'b'.repeat(24);
    const storyDetail = (): ProductionDetail => ({
      ...summary(DRAFT_ID, 'Draft one', true),
      durationMs: 18_000,
      outputs: [],
      videoTracks: [],
      otherClipCount: 0,
      brief: {},
      brandKit: { colors: [], productFileIds: [], characters: [] },
      deliverables: [{ kind: 'video', aspectRatio: '9:16', fileId: 'a'.repeat(24), durationMs: 18_000 }],
    });
    const storyApi = () => ({
      ...fakeProductionsApi(),
      get: vi.fn(async () => ok(storyDetail())),
      media: vi.fn(async () => ok({ url: 'b4m-media://clip', mimeType: 'video/mp4' })),
    });

    it('opens as the draft view and reloads both lists after a decision', async () => {
      const api = storyApi();
      const marketing = fakeMarketing(marketingState(), {
        decide: vi.fn(async () => ({ ok: true as const, value: { folder: '/Users/test/Downloads/Acme Notes' } })),
      });
      await mount(api, marketing);
      await click(`studio-productions-row-${DRAFT_ID}`);
      expect(find('product-draft-player-9x16')).not.toBeNull();
      expect(find('studio-production-clips')).toBeNull();
      const listCalls = api.list.mock.calls.length;
      await click('product-draft-approve');
      expect(marketing.decide).toHaveBeenCalledWith({ productionId: DRAFT_ID, decision: 'approve' });
      expect(api.list.mock.calls.length).toBe(listCalls + 2);
    });

    it('is read-only without the experiment', async () => {
      const api = storyApi();
      await mount(api);
      await click(`studio-productions-row-${DRAFT_ID}`);
      expect(find('product-draft-player-9x16')).not.toBeNull();
      expect(find('product-draft-approve')).toBeNull();
    });
  });
});
