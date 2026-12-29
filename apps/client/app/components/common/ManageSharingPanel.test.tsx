import React from 'react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';

const exploreFlag = vi.hoisted(() => ({ enabled: true, available: true, publicOpen: false }));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, ...exploreFlag }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: vi.fn(), patch: vi.fn().mockResolvedValue({ data: {} }) },
}));
const userState = vi.hoisted(() => ({
  currentUser: { id: 'u1' } as { id: string; organizationId?: string } | null,
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (state: typeof userState) => unknown) => select(userState),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
import { api } from '@client/app/contexts/ApiContext';
import { toast } from 'sonner';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { ManageSharingPanel } from './ManageSharingPanel';

const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const renderPanel = async (artifact: Record<string, unknown>, visibility = 'public') => {
  apiGet.mockClear().mockResolvedValue({ data: { artifact } });
  render(
    <Wrapper>
      <ManageSharingPanel
        publicId="pub-1"
        title="My Artifact"
        shareUrl="https://app.x/p/u/u1/s"
        visibility={visibility}
      />
    </Wrapper>
  );
  await screen.findByTestId('manage-sharing-panel');
};

describe('ManageSharingPanel', () => {
  beforeEach(() => {
    (api.patch as unknown as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue({ data: {} });
    userState.currentUser = { id: 'u1' };
  });

  describe('Show in Explore', () => {
    const openPublic = {
      visibility: 'public',
      accessGate: null,
      embedOrigins: [],
      commentPolicy: 'none',
      ownerId: 'u1',
    };
    const exploreToggle = () => screen.getByTestId('manage-explore-listing-toggle') as HTMLInputElement;

    it('sits directly under the search-engine switch, seeded from the record', async () => {
      await renderPanel({ ...openPublic, listedInExplore: true });
      const discoverable = screen.getByTestId('manage-discoverable-control');
      const explore = screen.getByTestId('manage-explore-listing-control');
      expect(discoverable.compareDocumentPosition(explore) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(exploreToggle().checked).toBe(true);
      expect(exploreToggle().disabled).toBe(false);
    });

    it('saves a change to the listing', async () => {
      await renderPanel(openPublic);
      fireEvent.click(exploreToggle());
      await waitFor(() =>
        expect(api.patch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: true })
      );
    });

    it('offers to show a page listed for signed-in people to everyone, and not one already shown to everyone', async () => {
      exploreFlag.publicOpen = true;
      try {
        await renderPanel({ ...openPublic, listedInExplore: true });
        fireEvent.click(screen.getByTestId('manage-explore-listing-show-to-everyone-btn'));
        await waitFor(() => expect(screen.queryByTestId('manage-explore-listing-audience-note')).toBeNull());
        expect(api.patch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', {
          listedInExplore: true,
          exploreAudience: 'everyone',
        });
        cleanup();
        await renderPanel({ ...openPublic, listedInExplore: true, exploreAudience: 'everyone' });
        expect(screen.queryByTestId('manage-explore-listing-audience-note')).toBeNull();
      } finally {
        exploreFlag.publicOpen = false;
      }
    });

    it('cannot be turned on by someone who manages but does not own the page', async () => {
      await renderPanel({ ...openPublic, ownerId: 'someone-else' });
      expect(exploreToggle().disabled).toBe(true);
    });

    it('stays visible but disabled on a gated page', async () => {
      await renderPanel({ ...openPublic, accessGate: { kind: 'passphrase' } });
      expect(exploreToggle().disabled).toBe(true);
      expect(screen.getByTestId('manage-explore-listing-helper').textContent).toBe(
        "This page has a passphrase, so it can't be shown to everyone in Explore."
      );
    });

    it('unlocks once the passphrase is removed, and waits for the owner to turn it on', async () => {
      await renderPanel({ ...openPublic, accessGate: { kind: 'passphrase' } });
      const helper = () => screen.getByTestId('manage-explore-listing-helper').textContent;
      fireEvent.click(screen.getByTestId('manage-explore-listing-blocking-step'));
      expect(document.activeElement).toBe(screen.getByTestId('manage-gate-passphrase'));

      fireEvent.click(screen.getByTestId('manage-gate-none'));
      expect(helper()).toBe('Not saved yet. Click Remove passphrase above to finish.');
      expect(exploreToggle().disabled).toBe(true);
      fireEvent.click(screen.getByTestId('manage-explore-listing-blocking-step'));
      expect(document.activeElement).toBe(screen.getByTestId('manage-gate-apply'));
      expect(api.patch).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('manage-gate-apply'));
      fireEvent.click(screen.getByTestId('confirmation-confirm-btn'));
      await waitFor(() => expect(exploreToggle().disabled).toBe(false));
      expect(exploreToggle().checked).toBe(false);
      expect(vi.mocked(api.patch).mock.calls).toEqual([['/api/publish/artifacts/pub-1', { accessGate: null }]]);
    });

    it('stays visible but disabled on a private page', async () => {
      await renderPanel({ ...openPublic, visibility: 'private' }, 'private');
      expect(exploreToggle().disabled).toBe(true);
    });

    describe('"Show to my team in Explore" on a personal page', () => {
      const personal = {
        ...openPublic,
        tier: 'user',
        scopeId: 'u1',
        accessGate: { kind: 'passphrase' },
        listedForTeam: false,
      };
      const teamToggle = () => screen.getByTestId('manage-team-share-toggle') as HTMLInputElement;
      const teamHelper = () => screen.getByTestId('manage-team-share-helper').textContent;

      beforeEach(() => {
        userState.currentUser = { id: 'u1', organizationId: 'org-1' };
        useSelectedAccount.setState({ selectedAccount: { id: 'org-1', name: 'Acme', personal: false } as never });
      });
      afterEach(() => useSelectedAccount.setState({ selectedAccount: null }));

      it('is available on a passphrase page, where the public switch is not', async () => {
        await renderPanel(personal);
        expect(exploreToggle().disabled).toBe(true);
        expect(teamToggle().checked).toBe(false);
        expect(teamHelper()).toContain(
          'Members of Acme can find this page in Explore and open it without the passphrase'
        );
        fireEvent.click(teamToggle());
        await waitFor(() =>
          expect(api.patch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedForTeam: true })
        );
      });

      it('says any email address opens an email-domain page', async () => {
        await renderPanel({ ...personal, accessGate: { kind: 'domain', allowedDomains: ['x.test'] } });
        expect(teamHelper()).toContain('open it with any email address');
      });

      it("does not call a page shown to another team Acme's", async () => {
        await renderPanel({ ...personal, listedForTeam: true, teamOrganizationId: 'org-2' });
        expect(teamToggle().checked).toBe(true);
        expect(teamHelper()).not.toContain('Acme');
      });

      it('can be turned off, but not on, by someone else who manages the page', async () => {
        await renderPanel({ ...personal, ownerId: 'u2' });
        expect(teamToggle().disabled).toBe(true);
        cleanup();
        await renderPanel({ ...personal, ownerId: 'u2', listedForTeam: true });
        expect(teamToggle().disabled).toBe(false);
      });

      it('is absent on a Team page, and without an organization unless it is already on', async () => {
        await renderPanel({ ...personal, tier: 'organization', scopeId: 'org-1' }, 'organization');
        expect(screen.queryByTestId('manage-team-share-toggle')).toBeNull();
        cleanup();
        useSelectedAccount.setState({ selectedAccount: null });
        userState.currentUser = { id: 'u1' };
        await renderPanel(personal);
        expect(screen.queryByTestId('manage-team-share-toggle')).toBeNull();
        cleanup();
        await renderPanel({ ...personal, listedForTeam: true });
        expect(teamToggle().disabled).toBe(false);
      });
    });

    describe('on a page published to a team', () => {
      const teamPage = { ...openPublic, tier: 'organization', scopeId: 'org-1', visibility: 'organization' };
      const helper = () => screen.getByTestId('manage-explore-listing-helper').textContent;
      const panel = (visibility: string) => (
        <Wrapper>
          <ManageSharingPanel publicId="pub-1" title="My Artifact" shareUrl="https://app.x/p" visibility={visibility} />
        </Wrapper>
      );
      const mountThenChange = async (artifact: Record<string, unknown>, from: string, to: string) => {
        apiGet.mockClear().mockResolvedValue({ data: { artifact } });
        const { rerender } = render(panel(from));
        await screen.findByTestId('manage-sharing-panel');
        rerender(panel(to));
      };

      beforeEach(() => {
        userState.currentUser = { id: 'u1', organizationId: 'org-1' };
        useSelectedAccount.setState({ selectedAccount: { id: 'org-1', name: 'Acme', personal: false } as never });
      });
      afterEach(() => useSelectedAccount.setState({ selectedAccount: null }));

      it('shows and saves the team listing, whatever the public one says', async () => {
        await renderPanel({ ...teamPage, listedForTeam: true, listedInExplore: false }, 'organization');
        expect(exploreToggle().checked).toBe(true);
        expect(helper()).toContain('Members of Acme can find this page');
        fireEvent.click(exploreToggle());
        await waitFor(() =>
          expect(api.patch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedForTeam: false })
        );
      });

      it("does not call another team's page Acme's", async () => {
        await renderPanel({ ...teamPage, scopeId: 'org-2' }, 'organization');
        expect(helper()).toContain('Members of your team');
      });

      it('works on a passphrase-gated Team page', async () => {
        await renderPanel({ ...teamPage, accessGate: { kind: 'passphrase' }, listedForTeam: true }, 'organization');
        expect(exploreToggle().checked).toBe(true);
        expect(exploreToggle().disabled).toBe(false);
      });

      it('has no team listing on a personal page shared with an organization', async () => {
        await renderPanel({ ...teamPage, tier: 'user', scopeId: 'u1', listedForTeam: true }, 'organization');
        expect(exploreToggle().disabled).toBe(true);
        expect(helper()).toBe("This page isn't public, so it can't be shown in Explore.");
      });

      it('names Team as a way in while the page is private', async () => {
        await renderPanel({ ...teamPage, visibility: 'private' }, 'private');
        expect(helper()).toContain('Share it with your team');
      });

      it('turns on when its owner shares the page with the team, and off again as public', async () => {
        await mountThenChange({ ...teamPage, visibility: 'private' }, 'private', 'organization');
        expect(exploreToggle().checked).toBe(true);
        cleanup();
        await mountThenChange({ ...teamPage, listedForTeam: true }, 'organization', 'public');
        expect(exploreToggle().checked).toBe(false);
        expect(exploreToggle().disabled).toBe(false);
      });

      it('stays off when someone else who manages the page shares it with the team', async () => {
        await mountThenChange({ ...teamPage, visibility: 'private', ownerId: 'u2' }, 'private', 'organization');
        expect(exploreToggle().checked).toBe(false);
        expect(exploreToggle().disabled).toBe(true);
      });
    });
  });

  it('open-public: shows share row, gate editor, and the embed editor', async () => {
    await renderPanel({ visibility: 'public', accessGate: null, embedOrigins: [], commentPolicy: 'none' });
    expect(screen.getByTestId('share-actions')).not.toBeNull();
    expect(screen.getByTestId('manage-gate-section')).not.toBeNull();
    expect(screen.getByTestId('manage-embed-section')).not.toBeNull();
  });

  it('gated: hides the embed editor (embedding is open-public only)', async () => {
    await renderPanel({
      visibility: 'public',
      accessGate: { kind: 'domain', allowedDomains: ['milliononmars.com'] },
      embedOrigins: [],
      commentPolicy: 'none',
    });
    expect(screen.getByTestId('manage-gate-section')).not.toBeNull();
    expect(screen.queryByTestId('manage-embed-section')).toBeNull();
  });

  it('tells the parent about an applied gate, so the row badge can follow it', async () => {
    const onGateChange = vi.fn();
    apiGet.mockClear().mockResolvedValue({
      data: { artifact: { visibility: 'public', accessGate: null, embedOrigins: [], commentPolicy: 'none' } },
    });
    render(
      <Wrapper>
        <ManageSharingPanel
          publicId="pub-1"
          title="My Artifact"
          shareUrl="https://app.x/p/u/u1/s"
          visibility="public"
          onGateChange={onGateChange}
        />
      </Wrapper>
    );
    await screen.findByTestId('manage-sharing-panel');

    fireEvent.click(screen.getByTestId('manage-gate-domain'));
    fireEvent.change(screen.getByTestId('manage-gate-domains-input'), { target: { value: 'acme.com' } });
    fireEvent.click(screen.getByTestId('manage-gate-apply'));

    await waitFor(() => expect(onGateChange).toHaveBeenCalledWith({ kind: 'domain', allowedDomains: ['acme.com'] }));
    // The panel's own state moved too: a gated page has no embed editor.
    expect(screen.queryByTestId('manage-embed-section')).toBeNull();
  });

  it('does not tell the parent about a gate when the save fails', async () => {
    const onGateChange = vi.fn();
    (api.patch as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('x'));
    apiGet.mockClear().mockResolvedValue({
      data: { artifact: { visibility: 'public', accessGate: null, embedOrigins: [], commentPolicy: 'none' } },
    });
    render(
      <Wrapper>
        <ManageSharingPanel
          publicId="pub-1"
          title="My Artifact"
          shareUrl="https://app.x/p/u/u1/s"
          visibility="public"
          onGateChange={onGateChange}
        />
      </Wrapper>
    );
    await screen.findByTestId('manage-sharing-panel');

    fireEvent.click(screen.getByTestId('manage-gate-domain'));
    fireEvent.change(screen.getByTestId('manage-gate-domains-input'), { target: { value: 'acme.com' } });
    fireEvent.click(screen.getByTestId('manage-gate-apply'));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(onGateChange).not.toHaveBeenCalled();
  });

  it('private with a stored gate: shows it, and clearing it tells the parent so the row badge can follow', async () => {
    const onGateChange = vi.fn();
    const apiPatch = api.patch as unknown as ReturnType<typeof vi.fn>;
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    apiGet.mockClear().mockResolvedValue({
      data: {
        artifact: {
          visibility: 'private',
          accessGate: { kind: 'passphrase' },
          embedOrigins: [],
          commentPolicy: 'none',
        },
      },
    });
    render(
      <Wrapper>
        <ManageSharingPanel
          publicId="pub-1"
          title="My Artifact"
          shareUrl="https://app.x/p/u/u1/s"
          visibility="private"
          onGateChange={onGateChange}
        />
      </Wrapper>
    );
    await screen.findByTestId('manage-sharing-panel');

    expect(screen.getByTestId('manage-gate-private-link-note')).not.toBeNull();
    expect(screen.queryByTestId('manage-gate-needs-public')).toBeNull();

    fireEvent.click(screen.getByTestId('manage-gate-clear'));
    fireEvent.click(screen.getByTestId('confirmation-confirm-btn'));

    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { accessGate: null }));
    await waitFor(() => expect(onGateChange).toHaveBeenCalledWith(null));
    await waitFor(() => expect(screen.getByTestId('manage-gate-needs-public')).not.toBeNull());
    expect(screen.queryByTestId('manage-gate-clear')).toBeNull();
  });

  it('private: hides embed and shows the gate needs-public hint', async () => {
    await renderPanel({ visibility: 'private', accessGate: null, embedOrigins: [], commentPolicy: 'none' }, 'private');
    expect(screen.queryByTestId('manage-embed-section')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('manage-gate-needs-public')).not.toBeNull());
  });
});

describe('ManageSharingPanel — search-listing toggle', () => {
  it('seeds the toggle ON from a listed artifact', async () => {
    // Pins setInitialDiscoverable: without it the switch renders OFF for an artifact
    // that is genuinely listed, and the owner sees a state that is not the truth.
    await renderPanel({
      visibility: 'public',
      accessGate: null,
      embedOrigins: [],
      commentPolicy: 'none',
      discoverable: true,
    });
    const toggle = screen.getByTestId('manage-discoverable-toggle') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
  });

  it('seeds the toggle OFF for an artifact that never opted in', async () => {
    await renderPanel({ visibility: 'public', accessGate: null, embedOrigins: [], commentPolicy: 'none' });
    const toggle = screen.getByTestId('manage-discoverable-toggle') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
  });

  it('hides the toggle for a gated artifact (it could never take effect)', async () => {
    await renderPanel({
      visibility: 'public',
      accessGate: { kind: 'passphrase' },
      embedOrigins: [],
      commentPolicy: 'none',
      discoverable: true,
    });
    expect(screen.queryByTestId('manage-discoverable-toggle')).toBeNull();
  });

  it('hides the toggle for a private artifact', async () => {
    await renderPanel({ visibility: 'private', accessGate: null, embedOrigins: [], commentPolicy: 'none' }, 'private');
    expect(screen.queryByTestId('manage-discoverable-toggle')).toBeNull();
  });
});

/** Helper text is dimmed by a theme text token, never `opacity`, which stacks on the token and drops it below AA. */
const expectTokenDimmed = (el: HTMLElement, token: 'secondary' | 'tertiary') => {
  const style = getComputedStyle(el);
  expect(['', '1']).toContain(style.opacity);
  expect(style.color).toContain(`--joy-palette-text-${token}`);
};

describe('ManageSharingPanel - helper text contrast', () => {
  it('dims the search-listing, embed and passphrase helper text with a text token, not opacity', async () => {
    await renderPanel({ visibility: 'public', accessGate: null, embedOrigins: ['example.com'], commentPolicy: 'none' });
    expectTokenDimmed(screen.getByText(/Off by default\. When off/), 'tertiary');
    expectTokenDimmed(screen.getByText(/Let specific websites show this artifact/), 'tertiary');
    expectTokenDimmed(screen.getByText(/Paste this where you want the artifact to appear/), 'tertiary');
    fireEvent.click(screen.getByTestId('manage-gate-passphrase'));
    expectTokenDimmed(screen.getByText(/Stored hashed - it cannot be shown again/), 'tertiary');
  });

  it('dims the needs-public hint with a text token, not opacity', async () => {
    await renderPanel({ visibility: 'private', accessGate: null, embedOrigins: [], commentPolicy: 'none' }, 'private');
    expectTokenDimmed(screen.getByTestId('manage-gate-needs-public'), 'tertiary');
  });
});
