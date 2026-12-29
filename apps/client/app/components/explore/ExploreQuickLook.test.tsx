// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ExploreItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ navigate: vi.fn(), copy: vi.fn(), mutate: vi.fn(), post: vi.fn() }));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => h.navigate,
  createLink: (component: unknown) => component,
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post } }));
vi.mock('@client/app/utils/copyToClipboard', () => ({ copyTextWithToast: h.copy }));
vi.mock('@client/app/hooks/data/explore', () => ({ useToggleReaction: () => ({ mutate: h.mutate }) }));

import { ExploreQuickLook, QUICK_LOOK_SANDBOX } from './ExploreQuickLook';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const item = (publicId: string, overrides: Partial<ExploreItem> = {}): ExploreItem => ({
  publicId,
  url: `/p/u/owner/${publicId}`,
  title: `Page ${publicId}`,
  tags: ['charts', 'space'],
  kind: 'page',
  publishedAt: new Date().toISOString(),
  viewCount: 3100,
  periodViews: 1,
  dailyViews: [],
  reactionCounts: { hot: 0, useful: 0, beautiful: 0, mindblown: 0 },
  myReactions: [],
  isOwn: false,
  publisher: { type: 'user', id: 'user-1', displayName: 'Ada Lovelace', avatarUrl: null },
  ...overrides,
});

const ITEMS = [item('a'), item('b'), item('c')];

function renderQuickLook(index: number | null, items: ExploreItem[] = ITEMS) {
  const onIndexChange = vi.fn();
  const onClose = vi.fn();
  render(<ExploreQuickLook items={items} index={index} onIndexChange={onIndexChange} onClose={onClose} />, {
    wrapper: TestWrapper,
  });
  return { onIndexChange, onClose };
}

const dialog = () => screen.getByTestId('explore-quicklook');

describe('ExploreQuickLook', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders nothing while closed', () => {
    renderQuickLook(null);
    expect(screen.queryByTestId('explore-quicklook')).toBeNull();
  });

  it.each([
    ['granted', () => Promise.resolve({ status: 204 })],
    ['refused', () => Promise.reject(new Error('403'))],
  ])('asks for team access before framing a passphrase page (%s)', async (_name, answer) => {
    let release = () => {};
    h.post.mockReturnValue(new Promise<void>(resolve => (release = resolve)).then(answer));
    renderQuickLook(0, [item('a', { passphraseProtected: true })]);
    expect(h.post).toHaveBeenCalledWith('/api/publish/gate/owner', { path: '/p/u/owner/a' });
    expect(screen.queryByTestId('explore-quicklook-frame')).toBeNull();
    release();
    expect((await screen.findByTestId('explore-quicklook-frame')).getAttribute('src')).toBe('/p/u/owner/a');
  });

  it('frames any other page straight away, asking for nothing', () => {
    renderQuickLook(0);
    expect(screen.getByTestId('explore-quicklook-frame')).toBeTruthy();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('is a labelled dialog framing the plain page URL in the sandbox, with header, reactions and tags', () => {
    renderQuickLook(1);
    expect(dialog().getAttribute('role')).toBe('dialog');
    expect(dialog().getAttribute('aria-label')).toBe('Quick look: Page b');
    const frame = screen.getByTestId('explore-quicklook-frame');
    expect(frame.getAttribute('src')).toBe('/p/u/owner/b');
    expect(frame.getAttribute('sandbox')).toBe(QUICK_LOOK_SANDBOX);
    expect(screen.getByText(/Ada Lovelace \u00b7 published .* \u00b7 3.1k views/)).toBeTruthy();
    expect(screen.getByTestId('explore-quicklook-open-btn').getAttribute('href')).toBe('/p/u/owner/b');
    expect(screen.getByTestId('explore-quicklook-open-btn').getAttribute('target')).toBe('_blank');
    expect(screen.getByText('How was it?')).toBeTruthy();
    expect(screen.getByTestId('reaction-bar-useful-btn')).toBeTruthy();
    expect(screen.getByTestId('explore-quicklook-tags').textContent).toBe('#charts #space');
  });

  it('shows a skeleton until the frame loads', () => {
    renderQuickLook(0);
    expect(screen.getByTestId('explore-quicklook-skeleton')).toBeTruthy();
    fireEvent.load(screen.getByTestId('explore-quicklook-frame'));
    expect(screen.queryByTestId('explore-quicklook-skeleton')).toBeNull();
  });

  it('steps with Left and Right and stops at the ends', () => {
    const middle = renderQuickLook(1);
    fireEvent.keyDown(dialog(), { key: 'ArrowRight' });
    fireEvent.keyDown(dialog(), { key: 'ArrowLeft' });
    expect(middle.onIndexChange.mock.calls).toEqual([[2], [0]]);
  });

  it('does not step past the first or last page', () => {
    const first = renderQuickLook(0, [item('a')]);
    fireEvent.keyDown(dialog(), { key: 'ArrowLeft' });
    fireEvent.keyDown(dialog(), { key: 'ArrowRight' });
    expect(first.onIndexChange).not.toHaveBeenCalled();
  });

  it('closes on Esc and on the close button', () => {
    const { onClose } = renderQuickLook(0);
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('explore-quicklook-close-btn'));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  describe('menu', () => {
    it('copies the full link with "Link copied"', async () => {
      renderQuickLook(0);
      fireEvent.click(screen.getByTestId('explore-quicklook-more-btn'));
      fireEvent.click(await screen.findByTestId('explore-quicklook-copy-link-btn'));
      expect(h.copy).toHaveBeenCalledWith(`${window.location.origin}/p/u/owner/a`, 'Link copied');
    });

    it("opens the author's profile and the report page", async () => {
      renderQuickLook(0);
      fireEvent.click(screen.getByTestId('explore-quicklook-more-btn'));
      fireEvent.click(await screen.findByTestId('explore-quicklook-profile-btn'));
      expect(h.navigate).toHaveBeenCalledWith({ to: '/profile/$id', params: { id: 'user-1' } });
      fireEvent.click(screen.getByTestId('explore-quicklook-more-btn'));
      fireEvent.click(await screen.findByTestId('explore-quicklook-report-btn'));
      expect(h.navigate).toHaveBeenCalledWith({ to: '/report/$id', params: { id: 'a' } });
    });

    it('Esc closes only the menu, not the dialog', async () => {
      const { onClose } = renderQuickLook(0);
      fireEvent.click(screen.getByTestId('explore-quicklook-more-btn'));
      const copy = await screen.findByTestId('explore-quicklook-copy-link-btn');
      fireEvent.keyDown(copy, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByTestId('explore-quicklook-copy-link-btn')).toBeNull());
      expect(screen.getByTestId('explore-quicklook')).toBeTruthy();
    });

    it('leaves out View profile for an organization page with no named author', async () => {
      renderQuickLook(0, [
        item('a', {
          publisher: { type: 'organization', id: 'o1', slug: 'acme', name: 'Org', logoUrl: null, verified: true },
        }),
      ]);
      fireEvent.click(screen.getByTestId('explore-quicklook-more-btn'));
      await screen.findByTestId('explore-quicklook-copy-link-btn');
      await waitFor(() => expect(screen.queryByTestId('explore-quicklook-profile-btn')).toBeNull());
    });
  });
});
