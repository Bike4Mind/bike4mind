// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatArtifactFacets } from '@shared/chat';
import { StatusSegments, type StatusFilter } from './StatusSegments';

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
  byAccess: { public: 1, passphrase: 0, organization: 0, private: 0, project: 0, domain: 0 },
};

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

async function render(value: StatusFilter, facets: ChatArtifactFacets | null, onChange = vi.fn()) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <StatusSegments value={value} facets={facets} onChange={onChange} />
      </CssVarsProvider>
    )
  );
  return onChange;
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('StatusSegments', () => {
  it('shows Live, All and Not published in that order, each with its count', async () => {
    await render('live', FACETS);
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.map(button => button.dataset.testid)).toEqual([
      'artifacts-place-status-live-btn',
      'artifacts-place-status-all-btn',
      'artifacts-place-status-notPublished-btn',
    ]);
    expect(byTestId('artifacts-place-status-live-btn-count')?.textContent).toBe('22');
    expect(byTestId('artifacts-place-status-all-btn-count')?.textContent).toBe('48');
    expect(byTestId('artifacts-place-status-notPublished-btn-count')?.textContent).toBe('26');
  });

  it('marks the selected segment and gives only Live the green dot', async () => {
    await render('all', FACETS);
    expect(byTestId('artifacts-place-status-all-btn')?.getAttribute('aria-pressed')).toBe('true');
    expect(byTestId('artifacts-place-status-live-btn')?.getAttribute('aria-pressed')).toBe('false');
    expect(
      byTestId('artifacts-place-status-live-btn')?.querySelector('[data-testid="artifacts-place-status-dot"]')
    ).not.toBeNull();
    expect(
      byTestId('artifacts-place-status-all-btn')?.querySelector('[data-testid="artifacts-place-status-dot"]')
    ).toBeNull();
  });

  it('leaves counts off until the facets arrive', async () => {
    await render('live', null);
    expect(byTestId('artifacts-place-status-live-btn-count')).toBeNull();
  });

  it('reports the segment picked', async () => {
    const onChange = await render('live', FACETS);
    await act(async () => byTestId('artifacts-place-status-notPublished-btn')?.click());
    expect(onChange).toHaveBeenCalledWith('notPublished');
  });
});
