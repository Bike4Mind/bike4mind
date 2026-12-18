// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatArtifactCounts, ChatArtifactFacets } from '@shared/chat';
import { DEFAULT_ARTIFACTS_FILTER, type ArtifactsFilter } from './artifactsFilter';
import { FilterPopover } from './FilterPopover';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const FACETS: ChatArtifactFacets = {
  all: 48,
  live: 22,
  notPublished: 26,
  byAccess: { public: 6, passphrase: 10, organization: 1, private: 5, project: 0, domain: 0 },
};
const COUNTS: ChatArtifactCounts = { all: 48, desktop: 20, web: 28, types: { html: 14, react: 4 } };

let root: Root | null = null;
let host: HTMLElement | null = null;
let latest: ArtifactsFilter = DEFAULT_ARTIFACTS_FILTER;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

function Harness({ start }: { start: ArtifactsFilter }) {
  const [filter, setFilter] = useState(start);
  latest = filter;
  return <FilterPopover filter={filter} counts={COUNTS} facets={FACETS} onChange={setFilter} />;
}

async function render(start: ArtifactsFilter = DEFAULT_ARTIFACTS_FILTER) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <Harness start={start} />
      </CssVarsProvider>
    )
  );
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = (id: string) => act(async () => byTestId(id)?.click());
const open = async () => {
  await click('artifacts-place-filter-btn');
  await act(async () => new Promise(resolve => setTimeout(resolve, 30)));
};

describe('FilterPopover', () => {
  it('opens checkbox groups for Access, Type and Origin with counts', async () => {
    await render();
    await open();
    expect(byTestId('artifacts-place-filter-popover')?.textContent).toMatch(/^Access.*Type.*Origin/);
    expect(byTestId('artifacts-place-access-passphrase-btn-count')?.textContent).toBe('10');
    expect(byTestId('artifacts-place-type-html-btn-count')?.textContent).toBe('14');
    expect(byTestId('artifacts-place-origin-desktop-btn-count')?.textContent).toBe('20');
    expect(byTestId('artifacts-place-access-public-btn')?.getAttribute('role')).toBe('menuitemcheckbox');
    expect(byTestId('artifacts-place-access-public-btn')?.getAttribute('aria-checked')).toBe('false');
  });

  it('counts active filters on the button and shows each as a removable pill, Clear from two', async () => {
    await render();
    expect(byTestId('artifacts-place-filter-btn')?.textContent).toBe('Filter');
    await open();

    await click('artifacts-place-access-public-btn');
    expect(byTestId('artifacts-place-filter-btn')?.textContent).toBe('Filter \u00b7 1');
    expect(byTestId('artifacts-place-filter-pill-access-public')?.textContent).toBe('Public');
    expect(byTestId('artifacts-place-filter-clear-btn')).toBeNull();
    // An access level only exists on a live page.
    expect(latest.status).toBe('live');

    await click('artifacts-place-type-html-btn');
    expect(byTestId('artifacts-place-filter-btn')?.textContent).toBe('Filter \u00b7 2');
    expect(byTestId('artifacts-place-access-public-btn')?.getAttribute('aria-checked')).toBe('true');
    expect(byTestId('artifacts-place-filter-pill-type-html')?.textContent).toBe('HTML');
    expect(byTestId('artifacts-place-filter-clear-btn')).not.toBeNull();
  });

  it('stays open while picking, and closes on a press outside or Escape', async () => {
    await render();
    await open();
    await click('artifacts-place-type-html-btn');
    expect(byTestId('artifacts-place-filter-popover')).not.toBeNull();
    await act(async () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(byTestId('artifacts-place-filter-btn')?.getAttribute('aria-expanded')).toBe('false');

    await open();
    await act(async () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(byTestId('artifacts-place-filter-btn')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('removes one value from its pill, and clears every group (keeping the status) from Clear', async () => {
    await render({ status: 'live', access: ['public', 'passphrase'], types: ['html'], origins: ['web'] });

    await click('artifacts-place-filter-pill-access-public-remove-btn');
    expect(latest.access).toEqual(['passphrase']);
    expect(byTestId('artifacts-place-filter-pill-access-public')).toBeNull();

    await click('artifacts-place-filter-clear-btn');
    expect(latest).toEqual({ ...DEFAULT_ARTIFACTS_FILTER, status: 'live' });
    expect(byTestId('artifacts-place-filter-btn')?.textContent).toBe('Filter');
  });
});
