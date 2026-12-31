import React from 'react';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';
import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import type { PublishedManageState } from '@client/app/utils/publishApi';
import { useLastTeamPublish } from '@client/app/hooks/useTeamPublishTarget';
import { PublishShareModal } from './PublishShareModal';
import { AccessGateEditor } from './AccessGateEditor';
import { MakeOfficialPost } from './MakeOfficialPost';
import { PUBLISH_ACCESS_META, type PublishAccess } from './PublishAccessBadge';
import type { PublishResult, PublishVisibility } from '@bike4mind/common';
import { toast } from 'sonner';

const ACME = { id: 'org-1', name: 'Acme' };
const ZEBRA = { id: 'org-2', name: 'Zebra' };
const NO_ORGS = { data: [] as (typeof ACME)[] | undefined, isLoading: false, isError: false };
const membership = vi.hoisted(() => ({
  current: undefined as unknown as { data?: { id: string; name: string }[]; isLoading: boolean; isError: boolean },
  refetch: vi.fn(),
}));
vi.mock('@client/app/hooks/data/organizations', () => ({
  useGetUserOrganizations: (userId?: string) => ({
    ...(userId ? membership.current : { data: undefined, isLoading: false, isError: false }),
    refetch: membership.refetch,
  }),
}));
beforeEach(() => {
  membership.current = NO_ORGS;
});

const publisherOrg = vi.hoisted(() => ({ current: null as { id: string; name: string; slug?: string } | null }));
vi.mock('@client/app/hooks/useOfficialPublisherOrg', () => ({
  useOfficialPublisherOrg: (enabled: boolean) => (enabled ? publisherOrg.current : null),
}));
vi.mock('@client/app/utils/s3', () => ({ useGetAppFileUrl: () => () => undefined }));
const exploreFlag = vi.hoisted(() => ({ enabled: true, available: true, publicOpen: false }));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, ...exploreFlag }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
const userState = vi.hoisted(() => ({
  currentUser: { id: 'me' } as { id: string; organizationId?: string } | null,
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (state: typeof userState) => unknown) => select(userState),
}));

// Mock the axios instance so we can assert the exact comment-policy PATCH an update issues
// (the restricted->open widening regression). Mocking at the transport level keeps the real
// publishApi helpers, whose URL/body shape is what we're verifying.
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn().mockResolvedValue({ data: {} }),
    patch: vi.fn().mockResolvedValue({ data: {} }),
    put: vi.fn().mockResolvedValue({ data: {} }),
    delete: vi.fn().mockResolvedValue({ data: {} }),
  },
}));
import { api } from '@client/app/contexts/ApiContext';
const apiPatch = api.patch as unknown as ReturnType<typeof vi.fn>;
const apiPost = api.post as unknown as ReturnType<typeof vi.fn>;
const apiDelete = api.delete as unknown as ReturnType<typeof vi.fn>;

const appTheme = extendTheme({ ...getThemeConfig() });
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

// One client for the file, emptied after each test so no cached query outlives the test that made it.
afterEach(() => queryClient.clear());

const noopPublish = vi.fn<() => Promise<PublishResult>>();

/** Read the checked radio input by its `value` attribute (visibility radios carry no label).
 *  Queries `document` because MUI `Modal` renders its content into a body portal, not `container`. */
const radio = (value: string) =>
  document.querySelector(`input[type="radio"][value="${value}"]`) as HTMLInputElement | null;

describe('PublishShareModal organization policy', () => {
  it('explains why public publication is unavailable before publishing', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { publicLinkBlockedReason: 'Your organization does not allow public links for this content.' },
    });
    const publish = vi.fn();
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={publish}
          title="Bound artifact"
          policySource={{ artifactId: 'artifact' }}
        />
      </Wrapper>
    );
    expect(await screen.findByTestId('publish-sharing-policy-explanation')).toHaveTextContent(
      'does not allow public links'
    );
    expect(radio('public')).toBeDisabled();
    await waitFor(() => expect(radio('private')).toBeChecked());
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('PublishShareModal \u2014 update seeds controls from the prior publication', () => {
  it('carries a PRIVATE, comments-off publication into update mode (does not reset to public)', async () => {
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={noopPublish}
          title="My artifact"
          // defaultVisibility intentionally 'public' - the found publication must override it.
          defaultVisibility="public"
          resolveExisting={() =>
            Promise.resolve({
              title: 'My artifact',
              versionsCount: 1,
              slug: 's',
              visibility: 'private',
              commentPolicy: 'none',
            })
          }
        />
      </Wrapper>
    );

    // Wait for the async lookup to resolve and reveal the update/new choice.
    await screen.findByTestId('publish-share-mode-update');

    expect(radio('update')?.checked).toBe(true);
    // The regression: without seeding, this would be 'public' + comments on.
    expect(radio('private')?.checked).toBe(true);
    expect(radio('public')?.checked).toBe(false);
    expect((screen.getByTestId('publish-share-comments-toggle') as HTMLInputElement).checked).toBe(false);
  });

  it('carries a PUBLIC, comments-open publication through unchanged', async () => {
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={noopPublish}
          title="My artifact"
          defaultVisibility="private"
          resolveExisting={() =>
            Promise.resolve({
              title: 'My artifact',
              versionsCount: 2,
              slug: 's',
              visibility: 'public',
              commentPolicy: 'open',
            })
          }
        />
      </Wrapper>
    );

    await screen.findByTestId('publish-share-mode-update');

    expect(radio('public')?.checked).toBe(true);
    expect(radio('private')?.checked).toBe(false);
    expect((screen.getByTestId('publish-share-comments-toggle') as HTMLInputElement).checked).toBe(true);
  });
});

describe('PublishShareModal - update helper text for content already in history', () => {
  const renderUpdate = (versionsCount: number) =>
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={noopPublish}
          title="My artifact"
          resolveExisting={() =>
            Promise.resolve({ title: 'My artifact', versionsCount, slug: 's', visibility: 'private' })
          }
        />
      </Wrapper>
    );

  it('says an identical re-publish adds no version when there is a single version, and conditions the update label on content being new to the page', async () => {
    renderUpdate(1);
    const helper = await screen.findByTestId('publish-share-update-helper');
    expect(helper).toHaveTextContent('adds a 2nd version');
    expect(helper).toHaveTextContent('If it matches the current version, no new version is added');
    expect(screen.getByText(/^Update "My artifact" - /)).toHaveTextContent(
      'adds a new version if the content is new to this page'
    );
  });

  it('says known content switches the page to the existing version when there are several', async () => {
    renderUpdate(3);
    const helper = await screen.findByTestId('publish-share-update-helper');
    expect(helper).toHaveTextContent('Currently 3 versions');
    expect(helper).toHaveTextContent('no new version is added and the page switches to that existing version');
  });
});

describe('PublishShareModal - immediate stored gate updates before readback', () => {
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  afterEach(() => {
    apiGet.mockReset();
    apiPatch.mockReset().mockResolvedValue({ data: {} });
    apiPost.mockReset().mockResolvedValue({ data: {} });
    vi.mocked(toast.warning).mockClear();
  });
  const publication: PublishResult = {
    publicId: 'gate-state',
    url: '/p/u/u1/gate-state',
    tier: 'user',
    scopeId: 'u1',
    slug: 'gate-state',
    visibility: 'public',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };
  const gates = [
    {
      kind: 'passphrase',
      stored: { kind: 'passphrase' },
      input: { kind: 'passphrase', passphrase: 'correct horse' },
      who: 'who also has the passphrase',
      viewersWho: 'who also have the passphrase',
      icon: 'KeyIcon',
    },
    {
      kind: 'domain',
      stored: { kind: 'domain', allowedDomains: ['example.com'] },
      input: { kind: 'domain', allowedDomains: ['example.com'] },
      who: 'who signs in with a verified email from an allowed domain',
      viewersWho: 'who sign in with a verified email from an allowed domain',
      icon: 'DomainIcon',
    },
  ] as const;

  const mockPendingReadback = (reopenedGate?: (typeof gates)[number]['stored']) => {
    // Only reopening's first record read resolves. Later seed reads cannot repair a missing local update.
    const pendingReadback = new Promise<never>(() => {});
    apiGet.mockReset().mockImplementation(() => pendingReadback);
    if (reopenedGate) {
      apiGet.mockResolvedValueOnce({
        data: { artifact: { visibility: 'private', accessGate: reopenedGate, commentPolicy: 'none' } },
      });
    }
    apiGet.mockImplementation((url: string) =>
      url.endsWith('/share-token') ? Promise.resolve({ data: { shareToken: null, shareLinks: [] } }) : pendingReadback
    );
    apiPatch.mockReset().mockResolvedValue({ data: {} });
    apiPost.mockReset().mockResolvedValue({ data: { shareToken: 'TOK', shareUrl: '/a/TOK' } });
  };

  const renderModal = (props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}) =>
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={vi.fn().mockResolvedValue(publication)}
          title="My artifact"
          {...props}
        />
      </Wrapper>
    );

  const stageGate = (kind: 'passphrase' | 'domain') => {
    fireEvent.click(radio(kind)!);
    if (kind === 'passphrase') {
      const passphrase = screen
        .getAllByTestId('publish-share-gate-passphrase')
        .find(element => element instanceof HTMLInputElement && element.type === 'password');
      expect(passphrase).toBeDefined();
      fireEvent.change(passphrase!, { target: { value: 'correct horse' } });
      return;
    }
    fireEvent.change(screen.getByTestId('publish-share-gate-domains'), { target: { value: 'example.com' } });
  };

  const expectGatedPrivateLink = async (gate: (typeof gates)[number], { visibilityHint = true } = {}) => {
    const createLink = await screen.findByTestId('publish-share-token-create');
    expect(createLink.textContent).toBe('Create private link');
    expect(screen.getByTestId('publish-share-token-label').textContent).toBe('Private link');
    expect(screen.getByTestId('publish-share-token-hint').textContent).toContain(gate.who);
    expect(screen.getByTestId('publish-share-token-hint').textContent).not.toContain('without signing in');
    if (visibilityHint)
      expect(screen.getByTestId('publish-share-visibility-private-hint').textContent).toBe(
        `Only you, and anyone you send a private link to. Private links open only for viewers ${gate.viewersWho}.`
      );
    fireEvent.click(createLink);
    const warning = await screen.findByTestId('publish-share-token-warning');
    expect(warning.getAttribute('data-access')).toBe(gate.kind);
    expect(warning.textContent).toBe(`Anyone with this link ${gate.who} can view.`);
    expect(within(warning).getByTestId(gate.icon)).toBeTruthy();
  };

  it.each(gates)('uses the reopened $kind gate while the follow-up seed GET is pending', async gate => {
    mockPendingReadback(gate.stored);
    renderModal({ resolvePublished: () => Promise.resolve(publication) });
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/publish/artifacts/gate-state'));
    await expectGatedPrivateLink(gate);
  });

  it.each([
    { mode: 'new', gate: gates[0] },
    { mode: 'update', gate: gates[1] },
  ] as const)(
    'uses a staged $gate.kind gate after $mode publish while the seed GET is pending',
    async ({ mode, gate }) => {
      mockPendingReadback();
      const publish = vi.fn().mockResolvedValue(publication);
      renderModal({
        publish,
        ...(mode === 'update'
          ? {
              resolveExisting: () =>
                Promise.resolve({ title: 'My artifact', slug: 'gate-state', visibility: 'public' as const }),
            }
          : {}),
      });
      if (mode === 'update') await screen.findByTestId('publish-share-mode-update');
      stageGate(gate.kind);
      fireEvent.click(screen.getByTestId('publish-share-create'));
      await screen.findByTestId('publish-share-url');
      expect(publish).toHaveBeenCalledWith('public', {
        mode,
        existingSlug: mode === 'update' ? 'gate-state' : undefined,
      });
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/gate-state', { accessGate: gate.input });
      fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
      await expectGatedPrivateLink(gate);
    }
  );

  it.each(gates)('uses a $kind gate applied live while the seed GET is pending', async gate => {
    mockPendingReadback();
    renderModal();
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    stageGate(gate.kind);
    fireEvent.click(screen.getByTestId('publish-share-gate-apply'));
    await waitFor(() => expect(screen.queryByTestId('publish-share-gate-apply')).toBeNull());
    expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/gate-state', { accessGate: gate.input });
    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    await expectGatedPrivateLink(gate);
  });

  // The stored gate must come from the reopened record or the successful PATCH itself: a seed GET that
  // never succeeds cannot be what makes the gated copy appear.
  const mockFailingSeedRead = (reopenedGate?: (typeof gates)[number]['stored']) => {
    mockPendingReadback();
    if (reopenedGate) {
      apiGet.mockResolvedValueOnce({
        data: { artifact: { visibility: 'private', accessGate: reopenedGate, commentPolicy: 'none' } },
      });
    }
    apiGet.mockImplementation((url: string) =>
      url.endsWith('/share-token')
        ? Promise.resolve({ data: { shareToken: null, shareLinks: [] } })
        : Promise.reject(new Error('Record unavailable'))
    );
  };

  it.each(gates)('uses the reopened $kind gate when the follow-up seed GET fails', async gate => {
    mockFailingSeedRead(gate.stored);
    renderModal({ resolvePublished: () => Promise.resolve(publication) });
    await screen.findByTestId('publish-share-url');
    await expectGatedPrivateLink(gate, { visibilityHint: false });
  });

  it.each(gates)('uses a staged $kind gate after publish when the seed GET fails', async gate => {
    mockFailingSeedRead();
    renderModal();
    stageGate(gate.kind);
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/gate-state', { accessGate: gate.input });
    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    await expectGatedPrivateLink(gate, { visibilityHint: false });
  });

  it('keeps the live passphrase gate when an older ungated seed read arrives afterward', async () => {
    mockPendingReadback();
    const seedRead = Promise.withResolvers<{ data: { artifact: { accessGate: null } } }>();
    apiGet.mockImplementation((url: string) =>
      url.endsWith('/share-token') ? Promise.resolve({ data: { shareToken: 'TOK', shareLinks: [] } }) : seedRead.promise
    );
    renderModal();
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    stageGate('passphrase');
    fireEvent.click(screen.getByTestId('publish-share-gate-apply'));
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('passphrase')
    );
    await act(async () => seedRead.resolve({ data: { artifact: { accessGate: null } } }));
    expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('passphrase');
    expect(screen.getByTestId('publish-share-token-warning').textContent).toContain('who also has the passphrase');
    expect(screen.queryByTestId('publish-share-embed-section')).toBeNull();
  });

  it('keeps a cleared live gate when an older gated seed read arrives afterward', async () => {
    mockPendingReadback();
    const seedRead = Promise.withResolvers<{ data: { artifact: { accessGate: { kind: 'passphrase' } } } }>();
    apiGet.mockImplementation((url: string) =>
      url.endsWith('/share-token') ? Promise.resolve({ data: { shareToken: 'TOK', shareLinks: [] } }) : seedRead.promise
    );
    renderModal();
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    fireEvent.click(radio('passphrase')!);
    fireEvent.click(radio('none')!);
    fireEvent.click(screen.getByTestId('publish-share-gate-apply'));
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-warning').textContent).toBe(
        'Anyone with this link can view without signing in.'
      )
    );
    await act(async () => seedRead.resolve({ data: { artifact: { accessGate: { kind: 'passphrase' } } } }));
    expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('public');
    expect(screen.getByTestId('publish-share-token-warning').textContent).toBe(
      'Anyone with this link can view without signing in.'
    );
    expect(screen.getByTestId('publish-share-embed-section')).toBeTruthy();
  });

  it.each([
    { mode: 'published', visibility: 'private' },
    { mode: 'reopened', visibility: 'private' },
    { mode: 'published', visibility: 'public' },
    { mode: 'reopened', visibility: 'public' },
  ] as const)(
    'does not promise ungated access when a $mode $visibility publication record cannot be read',
    async ({ mode, visibility }) => {
      mockPendingReadback();
      apiGet.mockImplementation((url: string) =>
        url.endsWith('/share-token')
          ? Promise.resolve({ data: { shareToken: 'TOK', shareLinks: [] } })
          : Promise.reject(new Error('Record unavailable'))
      );
      const unreadPublication = { ...publication, visibility };
      renderModal({
        defaultVisibility: visibility,
        publish: vi.fn().mockResolvedValue(unreadPublication),
        ...(mode === 'reopened' ? { resolvePublished: () => Promise.resolve(unreadPublication) } : {}),
      });
      if (mode === 'published') fireEvent.click(screen.getByTestId('publish-share-create'));
      const warning = await screen.findByTestId('publish-share-token-warning');
      expect(warning.textContent).toBe('Access settings are unavailable. Check access before sharing this link.');
      expect(warning.textContent).not.toContain('without signing in');
      expect(warning.getAttribute('data-access')).not.toBe('public');
      expect(screen.getByTestId('publish-share-token-label').textContent).toBe('Private link');
      expect(screen.getByTestId('publish-share-token-hint').textContent).not.toContain('without signing in');
      expect(screen.queryByTestId('publish-share-embed-section')).toBeNull();
      expect(screen.queryByTestId('publish-share-public-note')).toBeNull();
      await waitFor(() =>
        expect(toast.warning).toHaveBeenCalledWith('Could not refresh access settings. Check access before sharing.')
      );
    }
  );
});

describe('PublishShareModal \u2014 update re-asserts the PRESERVED comment policy', () => {
  const publishResult: PublishResult = {
    publicId: 'pub-1',
    url: '/p/u/u1/s',
    tier: 'user',
    scopeId: 'u1',
    slug: 's',
    visibility: 'public',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };

  const renderWithPrior = (commentPolicy: 'open' | 'restricted' | 'none') => {
    apiPatch.mockClear();
    const publish = vi.fn().mockResolvedValue(publishResult);
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={publish}
          title="My artifact"
          defaultVisibility="public"
          resolveExisting={() =>
            Promise.resolve({ title: 'My artifact', versionsCount: 2, slug: 's', visibility: 'public', commentPolicy })
          }
        />
      </Wrapper>
    );
    return { publish };
  };

  it('keeps a RESTRICTED policy restricted (never silently widens it to open)', async () => {
    renderWithPrior('restricted');

    await screen.findByTestId('publish-share-mode-update');
    // Seeded on because 'restricted' still allows comments.
    expect((screen.getByTestId('publish-share-comments-toggle') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId('publish-share-create'));

    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
    // The regression: the old blanket 'open' would widen the owner's restricted policy.
    expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { commentPolicy: 'restricted' });
  });

  it('re-asserts open for a comments-open prior', async () => {
    renderWithPrior('open');

    await screen.findByTestId('publish-share-mode-update');
    fireEvent.click(screen.getByTestId('publish-share-create'));

    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1));
    expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { commentPolicy: 'open' });
  });

  it('does not enable comments when the prior publication had them off', async () => {
    renderWithPrior('none');

    await screen.findByTestId('publish-share-mode-update');
    // Seeded off because the prior policy was 'none'.
    expect((screen.getByTestId('publish-share-comments-toggle') as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByTestId('publish-share-create'));

    // No comment-policy PATCH fires - the record keeps the server default 'none'.
    await screen.findByTestId('publish-share-url');
    expect(apiPatch).not.toHaveBeenCalled();
  });
});

describe('PublishShareModal \u2014 Team (organization) visibility option', () => {
  beforeEach(() => {
    membership.current = { data: [ACME], isLoading: false, isError: false };
  });
  const publishResult: PublishResult = {
    publicId: 'pub-org',
    url: '/p/o/org_42/s',
    tier: 'organization',
    scopeId: 'org_42',
    slug: 's',
    visibility: 'organization',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };

  it('omits the Team option for someone in no organization', () => {
    membership.current = NO_ORGS;
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={noopPublish} title="My artifact" />
      </Wrapper>
    );
    expect(radio('public')).not.toBeNull();
    expect(radio('private')).not.toBeNull();
    expect(radio('organization')).toBeNull();
  });

  it('offers the Team option, publishes with organization visibility when picked, and keeps all three options once shared', async () => {
    const publish = vi.fn().mockResolvedValue(publishResult);
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={publish} title="My artifact" defaultVisibility="public" />
      </Wrapper>
    );

    const orgRadio = radio('organization');
    expect(orgRadio).not.toBeNull();

    fireEvent.click(orgRadio!);
    fireEvent.click(screen.getByTestId('publish-share-create'));

    await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    // The dialog hands 'organization' to the publish callback, which maps it to an org-tier page.
    expect(publish).toHaveBeenCalledWith('organization', expect.objectContaining({ mode: 'new' }));

    // org-tier record: Private is valid at every tier (SCOPE_POLICY), so the owner can take a
    // Team page back to owner-only from here.
    await screen.findByTestId('publish-share-url');
    expect(radio('public')).not.toBeNull();
    expect(radio('organization')).not.toBeNull();
    expect(radio('private')).not.toBeNull();
  });

  it('does NOT offer Team in the shared phase after a user-tier publish (would 403 org members)', async () => {
    // Regression: a user-tier page live-switched to org visibility is served only where
    // scopeId === viewer.organizationId; scopeId is the user id, so org members get 403.
    // Moving to org scope requires re-publishing, not a visibility PATCH - so Team must not
    // be offered on a user-tier record in the shared phase.
    const userTierResult: PublishResult = {
      publicId: 'pub-user',
      url: '/p/u/u1/s',
      tier: 'user',
      scopeId: 'u1',
      slug: 's',
      visibility: 'public',
      publishedAt: '2026-01-01T00:00:00.000Z',
    };
    const publish = vi.fn().mockResolvedValue(userTierResult);
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={publish} title="My artifact" defaultVisibility="public" />
      </Wrapper>
    );

    // Choose phase: Team is offered.
    expect(radio('organization')).not.toBeNull();
    fireEvent.click(screen.getByTestId('publish-share-create'));

    // Shared phase (user-tier result): Team is withdrawn; only Public/Private remain.
    await screen.findByTestId('publish-share-url');
    expect(radio('public')).not.toBeNull();
    expect(radio('private')).not.toBeNull();
    expect(radio('organization')).toBeNull();
  });
});

describe('PublishShareModal - domain access gate', () => {
  const publishResult: PublishResult = {
    publicId: 'pub-1',
    url: '/p/u/u1/s',
    tier: 'user',
    scopeId: 'u1',
    slug: 's',
    visibility: 'public',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };

  it('sends the domain gate entries AS ENTERED on publish (subdomain not reduced)', async () => {
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    const publish = vi.fn().mockResolvedValue(publishResult);
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={publish} title="My artifact" defaultVisibility="public" />
      </Wrapper>
    );
    fireEvent.click(radio('domain')!);
    fireEvent.change(screen.getByTestId('publish-share-gate-domains'), { target: { value: 'mail.acme.com' } });
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', {
        accessGate: { kind: 'domain', allowedDomains: ['mail.acme.com'] },
      })
    );
  });
});

describe('PublishShareModal - no-sign-in (/a) share link', () => {
  const publishResult: PublishResult = {
    publicId: 'pub-1',
    url: '/p/u/u1/s',
    tier: 'user',
    scopeId: 'u1',
    slug: 's',
    visibility: 'private',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };

  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;

  const renderShared = async (visibility: PublishVisibility = 'private', liveToken: string | null = null) => {
    apiGet.mockClear().mockImplementation((url: string) =>
      Promise.resolve({
        data: url.endsWith('/share-token') ? { shareToken: liveToken, shareLinks: [] } : { artifact: {} },
      })
    );
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    apiPost.mockClear().mockResolvedValue({ data: { shareToken: 'TOK', shareUrl: '/a/TOK' } });
    apiDelete.mockClear().mockResolvedValue({ data: {} });
    const publish = vi.fn().mockResolvedValue({ ...publishResult, visibility });
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={publish}
          title="My artifact"
          defaultVisibility={visibility}
        />
      </Wrapper>
    );
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url'); // shared phase
  };

  it('revokes an existing token when organization policy blocks new public links', async () => {
    apiGet.mockImplementation((url: string) =>
      Promise.resolve({
        data: url.endsWith('/policy')
          ? { publicLinkBlockedReason: 'Your organization does not allow public links for this content.' }
          : url.endsWith('/share-token')
            ? { shareToken: 'OLD', shareLinks: [] }
            : { artifact: {} },
      })
    );
    apiDelete.mockClear().mockResolvedValue({ data: {} });
    apiPost.mockClear();
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          title="Bound artifact"
          policySource={{ artifactId: 'artifact' }}
          defaultVisibility="private"
          publish={vi.fn().mockResolvedValue(publishResult)}
        />
      </Wrapper>
    );
    await screen.findByTestId('publish-sharing-policy-explanation');
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-token-revoke');
    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/api/publish/pub-1/share-token'));
    expect(apiPost).not.toHaveBeenCalledWith('/api/publish/pub-1/share-token', expect.anything());
  });

  it('hides the section for a public page, whose main link already opens without sign-in', async () => {
    await renderShared('public');
    expect(screen.queryByTestId('publish-share-token-section')).toBeNull();
  });

  it('shows a live link left from a past session on a public page so it can still be revoked', async () => {
    await renderShared('public', 'OLD');
    const input = (await screen.findByTestId('publish-share-token-url')) as HTMLInputElement;
    expect(input.value).toContain('/a/OLD');
    expect(apiGet).toHaveBeenCalledWith('/api/publish/pub-1/share-token');
    expect(apiPost).not.toHaveBeenCalledWith('/api/publish/pub-1/share-token', expect.anything());
    expect(screen.getByTestId('publish-share-token-revoke')).not.toBeNull();
  });

  it('keeps a link minted while private after switching to public, then hides it on revoke', async () => {
    await renderShared();
    fireEvent.click(screen.getByTestId('publish-share-token-create'));
    await screen.findByTestId('publish-share-token-url');

    fireEvent.click(radio('public')!);
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(screen.getByTestId('publish-share-token-hint').textContent).toContain('already opens for anyone');

    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));
    await waitFor(() => expect(screen.queryByTestId('publish-share-token-section')).toBeNull());
  });

  it('says the main link of a private page only opens for the owner, and mints the /a link on demand in a copyable field', async () => {
    await renderShared();
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-hint').textContent).toContain('only opens for you')
    );

    // Lazy: no token until the owner asks. The create button is shown first.
    expect(screen.queryByTestId('publish-share-token-url')).toBeNull();
    fireEvent.click(screen.getByTestId('publish-share-token-create'));

    const input = (await screen.findByTestId('publish-share-token-url')) as HTMLInputElement;
    expect(input.value).toContain('/a/TOK');
    expect(apiPost).toHaveBeenCalledWith('/api/publish/pub-1/share-token', { regenerate: false });
  });

  it('regenerate rotates the token (regenerate:true)', async () => {
    await renderShared();
    fireEvent.click(screen.getByTestId('publish-share-token-create'));
    await screen.findByTestId('publish-share-token-url');

    apiPost.mockResolvedValueOnce({ data: { shareToken: 'TOK2', shareUrl: '/a/TOK2' } });
    fireEvent.click(screen.getByTestId('publish-share-token-regenerate'));

    await waitFor(() => expect(apiPost).toHaveBeenCalledWith('/api/publish/pub-1/share-token', { regenerate: true }));
  });

  it('revoke drops the token and returns to the create affordance', async () => {
    await renderShared();
    fireEvent.click(screen.getByTestId('publish-share-token-create'));
    await screen.findByTestId('publish-share-token-url');

    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));

    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/api/publish/pub-1/share-token'));
    await waitFor(() => expect(screen.queryByTestId('publish-share-token-url')).toBeNull());
    expect(screen.getByTestId('publish-share-token-create')).not.toBeNull();
  });
});

describe('PublishShareModal - embed allowlist', () => {
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  const publishResult: PublishResult = {
    publicId: 'pub-1',
    url: '/p/u/u1/s',
    tier: 'user',
    scopeId: 'u1',
    slug: 's',
    visibility: 'public',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };

  const renderShared = async (seed: { embedOrigins?: string[]; accessGate?: unknown } = {}) => {
    apiGet.mockClear().mockResolvedValue({
      data: { artifact: { embedOrigins: seed.embedOrigins ?? [], accessGate: seed.accessGate ?? null } },
    });
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    const publish = vi.fn().mockResolvedValue(publishResult);
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={publish} title="My artifact" defaultVisibility="public" />
      </Wrapper>
    );
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url'); // shared phase
  };

  it('adds a valid origin, PATCHing the allowlist and showing a chip', async () => {
    await renderShared();
    await screen.findByTestId('publish-share-embed-section');

    const input = screen.getByTestId('publish-share-embed-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'https://erikbethke.com' } });
    fireEvent.click(screen.getByTestId('publish-share-embed-add'));

    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', {
        embedOrigins: ['https://erikbethke.com'],
      })
    );
    await screen.findByTestId('publish-share-embed-chip-https://erikbethke.com');
    // The copy-paste iframe snippet appears once an origin is allowed.
    expect((screen.getByTestId('publish-share-embed-snippet') as HTMLTextAreaElement).value).toContain(
      '/p/u/u1/s?embed=1'
    );
  });

  it('seeds existing origins and removes one (PATCHing the reduced list)', async () => {
    await renderShared({ embedOrigins: ['https://erikbethke.com'] });
    await screen.findByTestId('publish-share-embed-chip-https://erikbethke.com');

    fireEvent.click(screen.getByTestId('publish-share-embed-remove-https://erikbethke.com'));
    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { embedOrigins: [] }));
  });

  it('rejects a non-https origin client-side (no PATCH)', async () => {
    await renderShared();
    await screen.findByTestId('publish-share-embed-section');

    const input = screen.getByTestId('publish-share-embed-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'http://insecure.com' } });
    fireEvent.click(screen.getByTestId('publish-share-embed-add'));

    // No embedOrigins PATCH (other unrelated PATCHes may fire on entering shared phase).
    expect(apiPatch.mock.calls.some(([, body]) => body && 'embedOrigins' in body)).toBe(false);
  });

  it('hides the embed section while a gate is live', async () => {
    await renderShared({ accessGate: { kind: 'domain', allowedDomains: ['milliononmars.com'] } });
    await waitFor(() => expect(apiGet).toHaveBeenCalled());
    expect(screen.queryByTestId('publish-share-embed-section')).toBeNull();
  });
});

/**
 * Pre-publish completeness gate. A /p/ link can be handed to a teammate before anyone
 * notices the artifact's controls are inert, so the warning is acknowledge-to-proceed
 * rather than passive - but never a hard block, since the signal is a heuristic.
 */
describe('PublishShareModal - incomplete-artifact warning', () => {
  const renderWith = (incompleteWarning?: string) =>
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={noopPublish}
          title="My artifact"
          incompleteWarning={incompleteWarning}
        />
      </Wrapper>
    );

  it('shows nothing and leaves publish enabled when the content looks complete', () => {
    renderWith(undefined);

    expect(screen.queryByTestId('publish-share-incomplete-warning')).toBeNull();
    expect(screen.getByTestId('publish-share-create')).not.toBeDisabled();
  });

  it('disables publish until the warning is acknowledged', () => {
    renderWith('Parts of this artifact look like placeholders.');

    expect(screen.getByTestId('publish-share-incomplete-warning')).toBeInTheDocument();
    expect(screen.getByTestId('publish-share-create')).toBeDisabled();

    fireEvent.click(screen.getByTestId('publish-share-incomplete-ack'));

    expect(screen.getByTestId('publish-share-create')).not.toBeDisabled();
  });

  it('does not publish while the warning stands unacknowledged', () => {
    renderWith('Parts of this artifact look like placeholders.');

    fireEvent.click(screen.getByTestId('publish-share-create'));

    expect(noopPublish).not.toHaveBeenCalled();
  });
});

describe('PublishShareModal \u2014 search-engine listing is opt-in', () => {
  const renderModal = (props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}) =>
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={noopPublish}
          title="My artifact"
          defaultVisibility="public"
          {...props}
        />
      </Wrapper>
    );

  it('defaults the search-listing toggle to OFF for a fresh public publish, says so, and keeps the switch from shrinking', () => {
    renderModal();
    const toggle = screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    // On a narrow viewport the switch must not shrink beside the long helper text.
    expect(getComputedStyle(screen.getByTestId('publish-share-discoverable-switch')).flexShrink).toBe('0');
    const textColumn = getComputedStyle(screen.getByTestId('publish-share-discoverable-text'));
    expect(textColumn.flexGrow).toBe('1');
    expect(textColumn.minWidth).toBe('0px');

    // The public warning must say what "public" does NOT mean - this is the exact
    // expectation gap that made "anyone with the link" read as "unlisted".
    expect(screen.getByText(/stays out of search engines unless you turn on/i)).toBeTruthy();
    expect(screen.getByText(/won't show up in Google/i)).toBeTruthy();
  });

  it('hides the toggle for a private item - it could never take effect there', () => {
    renderModal({ defaultVisibility: 'private' });
    expect(screen.queryByTestId('publish-share-discoverable-toggle')).toBeNull();
  });

  it('seeds the toggle ON from a prior publication that opted in', async () => {
    renderModal({
      resolveExisting: () =>
        Promise.resolve({
          title: 'My artifact',
          versionsCount: 1,
          slug: 's',
          visibility: 'public',
          commentPolicy: 'none',
          discoverable: true,
        }),
    });
    await waitFor(() => {
      const toggle = screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement;
      expect(toggle.checked).toBe(true);
    });
  });

  it('drops a staged listing choice when the user switches away from Public', () => {
    // Otherwise the flag is parked on a hidden control and silently arms itself the
    // next time someone widens the artifact back to public.
    renderModal();
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));
    expect((screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    expect(screen.queryByTestId('publish-share-discoverable-toggle')).toBeNull();

    // Back to Public: starts from OFF, not from the stale staged choice.
    fireEvent.click(screen.getByTestId('publish-share-visibility-public'));
    expect((screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement).checked).toBe(false);
  });

  it('keeps the staged listing choice consistent with storage across a gate round-trip', () => {
    // Review point (c): resetting on a gate PICK was local-only, because a gate is not
    // persisted until "Update access". That made the switch read OFF while storage still
    // said true. The switch now holds its value; what stops a gated artifact from being
    // persisted as listed is the publish-time guard (covered separately below).
    renderModal();
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));

    fireEvent.click(radio('passphrase')!);
    expect(screen.queryByTestId('publish-share-discoverable-toggle')).toBeNull();

    fireEvent.click(radio('none')!);
    expect((screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement).checked).toBe(true);
  });

  const publishAndWait = async (props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}) => {
    const publish = vi.fn().mockResolvedValue({ publicId: 'pub-1', url: '/p/u/me/s', tier: 'user' });
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={publish}
          title="My artifact"
          defaultVisibility="public"
          {...props}
        />
      </Wrapper>
    );
    return publish;
  };

  it('PATCHes discoverable:true after publishing when the switch was staged ON', async () => {
    // The feature's primary happy path: stage ON, publish, artifact becomes discoverable.
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    await publishAndWait();
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));
    fireEvent.click(screen.getByTestId('publish-share-create'));

    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { discoverable: true }));
  });

  it('does NOT PATCH discoverable:true when a gate was staged alongside it', async () => {
    // The `gateKind === 'none'` conjunct is load-bearing: persisting true on a gated
    // artifact would arm a silent opt-in for whenever the gate is later removed.
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    await publishAndWait();
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));
    fireEvent.click(radio('passphrase')!);
    // The gate radio and the passphrase Input share this testid, so query by input type.
    fireEvent.change(document.querySelector('input[type="password"]')!, {
      target: { value: 'a-long-enough-passphrase' },
    });
    fireEvent.click(screen.getByTestId('publish-share-create'));

    await waitFor(() => expect(screen.queryByTestId('publish-share-url')).not.toBeNull());
    expect(apiPatch).not.toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { discoverable: true });
  });

  it('PATCHes discoverable:false to DE-LIST a previously-listed artifact', async () => {
    // finalize does not $set discoverable, so a re-publish preserves it - the OFF
    // direction has to be written explicitly or the dialog can never turn it off.
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    await publishAndWait({
      resolveExisting: () =>
        Promise.resolve({
          title: 'My artifact',
          versionsCount: 1,
          slug: 's',
          visibility: 'public',
          commentPolicy: 'none',
          discoverable: true,
        }),
    });
    // Wait for seeding, then switch it off before publishing.
    await waitFor(() =>
      expect((screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement).checked).toBe(true)
    );
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));
    fireEvent.click(screen.getByTestId('publish-share-create'));

    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { discoverable: false }));
  });

  it('shows a personal page as unlisted when turning the listing on fails', async () => {
    const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
    apiGet.mockResolvedValue({ data: { artifact: { visibility: 'public', discoverable: false } } });
    apiPatch
      .mockClear()
      .mockImplementation((_url: string, body: Record<string, unknown>) =>
        'discoverable' in body ? Promise.reject(new Error('nope')) : Promise.resolve({ data: {} })
      );
    await publishAndWait();
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(screen.getByTestId('publish-share-discoverable-toggle')).not.toBeChecked();
    apiGet.mockReset();
    apiPatch.mockReset().mockResolvedValue({ data: {} });
  });

  it('rolls the live toggle back when the PATCH fails', async () => {
    await publishAndWait();
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');

    apiPatch.mockClear().mockRejectedValueOnce(new Error('nope'));
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));
    await waitFor(() =>
      expect((screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement).checked).toBe(false)
    );
  });

  it('does not PATCH discoverable while still staging a fresh publish', () => {
    apiPatch.mockClear();
    renderModal();
    fireEvent.click(screen.getByTestId('publish-share-discoverable-toggle'));
    // Nothing exists to PATCH yet; the choice is applied after publish succeeds.
    expect(apiPatch).not.toHaveBeenCalledWith(expect.stringContaining('/api/publish/artifacts/'), {
      discoverable: true,
    });
  });
});

describe('PublishShareModal - plain-language copy', () => {
  it('labels the default option in plain words with no warning glyph', () => {
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={vi.fn()} title="My artifact" defaultVisibility="public" />
      </Wrapper>
    );
    const option = screen.getByTestId('publish-share-visibility-public');
    expect(option.textContent).toContain('Anyone with the link');
    expect(document.body.textContent).not.toContain('\u26a0');
    expect(document.body.textContent).not.toContain('List in search engines');
    // The gate options name the same secret the passphrase option asks for.
    expect(document.body.textContent).not.toContain('passcode');
  });
});

describe('PublishShareModal - publish failure toast', () => {
  const rejectWith = (status: number, data: unknown) =>
    vi.fn().mockRejectedValue(
      new AxiosError(
        'Request failed',
        'ERR_BAD_REQUEST',
        undefined,
        {},
        {
          status,
          statusText: '',
          data,
          headers: {},
          config: { headers: new AxiosHeaders() },
        }
      )
    );

  const publishAndFail = async (publish: ReturnType<typeof vi.fn>) => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 1);
    toastError.mockClear();
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={publish} title="My artifact" defaultVisibility="private" />
      </Wrapper>
    );
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    const [message] = toastError.mock.calls[0];
    toastError.mockRestore();
    return message;
  };

  it("shows the validator's reason rather than the bare 'Validation failed'", async () => {
    const message = await publishAndFail(
      rejectWith(422, {
        error: 'Validation failed',
        violations: [
          { type: 'forbidden_pattern', message: 'Provide a single self-contained component.', file: 'index.html' },
        ],
      })
    );

    expect(message).toBe('Provide a single self-contained component.');
  });

  it('keeps the server error for a failure without violations', async () => {
    expect(await publishAndFail(rejectWith(403, { error: 'Not allowed to publish here' }))).toBe(
      'Not allowed to publish here'
    );
  });
});

describe('PublishShareModal - reopening an already-published reply', () => {
  const live: PublishResult = {
    publicId: 'live-1',
    url: '/p/r/live-1',
    tier: 'user',
    scopeId: 'u1',
    slug: 'r-live-1',
    visibility: 'public',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;

  const renderReopened = (resolvePublished: () => Promise<PublishResult | null>) => {
    apiGet.mockReset().mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/share-token')
          ? { data: { shareToken: null } }
          : {
              data: {
                artifact: { visibility: 'public', accessGate: null, commentPolicy: 'none', discoverable: false },
              },
            }
      )
    );
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    const publish = vi.fn();
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={publish}
          title="An answer"
          resolvePublished={resolvePublished}
        />
      </Wrapper>
    );
    return publish;
  };

  it('opens on the existing link and its current visibility, and choosing Private PATCHes that record instead of publishing again', async () => {
    const publish = renderReopened(() => Promise.resolve(live));
    const url = (await screen.findByTestId('publish-share-url')) as HTMLInputElement;
    expect(url.value).toContain('/p/r/live-1');
    expect(radio('public')?.checked).toBe(true);
    expect(screen.getByTestId('publish-share-intro').textContent).not.toContain('Nothing is published');

    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/live-1', { visibility: 'private' })
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('holds the create button until the lookup settles, then falls back to the publish form', async () => {
    let settle: (v: PublishResult | null) => void = () => {};
    renderReopened(() => new Promise(r => (settle = r)));
    expect((screen.getByTestId('publish-share-create') as HTMLButtonElement).disabled).toBe(true);
    settle(null);
    await waitFor(() => expect((screen.getByTestId('publish-share-create') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('publish-share-url')).toBeNull();
  });

  it('reopening seeds every control from the record, not from the lookup row', async () => {
    renderReopened(() => Promise.resolve({ ...live, visibility: 'public' }));
    apiGet.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/share-token')
          ? { data: { shareToken: 'tok-zq9' } }
          : {
              data: {
                artifact: {
                  visibility: 'private',
                  accessGate: { kind: 'domain', allowedDomains: ['example.com'] },
                  commentPolicy: 'open',
                  discoverable: true,
                },
              },
            }
      )
    );
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(radio('private')?.checked).toBe(true));
    expect(radio('public')?.checked).toBe(false);
    expect((screen.getByTestId('publish-share-comments-toggle') as HTMLInputElement).checked).toBe(true);
    expect(((await screen.findByTestId('publish-share-token-url')) as HTMLInputElement).value).toContain('/a/tok-zq9');
    // The gate control only renders while public; switching there shows the seeded gate.
    fireEvent.click(screen.getByTestId('publish-share-visibility-public'));
    const domains = (await screen.findByTestId('publish-share-gate-domains')) as HTMLInputElement;
    expect(domains.value).toBe('example.com');
  });

  it('reopening seeds the search-listing switch from the record when it is public and ungated', async () => {
    renderReopened(() => Promise.resolve({ ...live, visibility: 'private' }));
    apiGet.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/share-token')
          ? { data: { shareToken: null } }
          : {
              data: {
                artifact: { visibility: 'public', accessGate: null, commentPolicy: 'none', discoverable: true },
              },
            }
      )
    );
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(radio('public')?.checked).toBe(true));
    expect((screen.getByTestId('publish-share-discoverable-toggle') as HTMLInputElement).checked).toBe(true);
  });

  it('reopening still shows the link and lookup visibility when the record read fails', async () => {
    renderReopened(() => Promise.resolve({ ...live, visibility: 'private' }));
    apiGet.mockImplementation((url: string) =>
      url.endsWith('/share-token') ? Promise.resolve({ data: { shareToken: null } }) : Promise.reject(new Error('boom'))
    );
    const url = (await screen.findByTestId('publish-share-url')) as HTMLInputElement;
    expect(url.value).toContain('/p/r/live-1');
    await waitFor(() => expect(radio('private')?.checked).toBe(true));
  });

  it('reopening falls back to the publish form when the lookup rejects', async () => {
    renderReopened(() => Promise.reject(new Error('x')));
    await waitFor(() => expect((screen.getByTestId('publish-share-create') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByTestId('publish-share-url')).toBeNull();
    expect(screen.queryByText(/Checking/)).toBeNull();
  });

  it('a reopened Team page shows Team as selected even outside a team context, and can be taken to Private on the same record', async () => {
    const publish = renderReopened(() =>
      Promise.resolve({ ...live, tier: 'organization', scopeId: 'org1', visibility: 'organization' })
    );
    apiGet.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/share-token')
          ? { data: { shareToken: null } }
          : {
              data: {
                artifact: { visibility: 'organization', accessGate: null, commentPolicy: 'none', discoverable: false },
              },
            }
      )
    );
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(radio('organization')?.checked).toBe(true));
    expect(radio('public')?.checked).toBe(false);
    expect(radio('private')?.checked).toBe(false);
    // With no caller hint, the Team row says what the access badge says.
    expect(screen.getByTestId('publish-share-visibility-organization').textContent).toContain(
      PUBLISH_ACCESS_META.organization.description
    );

    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/live-1', { visibility: 'private' })
    );
    expect(publish).not.toHaveBeenCalled();
  });

  it('ignores an old page lookup that completes after dismissing and opening a different artifact', async () => {
    const details = Promise.withResolvers<{ data: { artifact: Partial<PublishedManageState> } }>();
    const shareLink = Promise.withResolvers<{ data: { shareToken: null } }>();
    apiGet
      .mockReset()
      .mockImplementation((url: string) => (url.endsWith('/share-token') ? shareLink.promise : details.promise));
    const publish = vi.fn();
    const resolvePublished = () => Promise.resolve(live);
    const view = (open: boolean, previousArtifact: boolean) => (
      <Wrapper>
        <PublishShareModal
          open={open}
          onClose={() => {}}
          publish={publish}
          title={previousArtifact ? 'An answer' : 'A private artifact'}
          defaultVisibility={previousArtifact ? 'public' : 'private'}
          resolvePublished={previousArtifact ? resolvePublished : undefined}
        />
      </Wrapper>
    );

    const { rerender } = render(view(true, true));
    expect(screen.getByTestId('publish-share-create')).toBeDisabled();
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/publish/live-1/share-token'));

    rerender(view(false, true));
    expect(screen.queryByTestId('publish-share-modal')).toBeNull();
    rerender(view(true, false));
    expect(screen.getByTestId('publish-share-create')).toBeEnabled();

    await act(async () => {
      shareLink.resolve({ data: { shareToken: null } });
      details.resolve({ data: { artifact: { visibility: 'public', listedInExplore: true } } });
    });
    expect(screen.queryByTestId('publish-share-url')).toBeNull();
    expect(radio('private')).toBeChecked();
    expect(screen.getByTestId('publish-share-explore-listing-toggle')).not.toBeChecked();
    expect(screen.getByTestId('publish-share-create')).toBeEnabled();
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('PublishShareModal - reopening an already-published artifact', () => {
  const live: PublishResult = {
    publicId: 'art-1',
    url: '/p/u/u1/my-artifact',
    tier: 'user',
    scopeId: 'u1',
    slug: 'my-artifact',
    visibility: 'private',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };
  const existing = { title: 'My artifact', slug: 'my-artifact', visibility: 'private' as const };
  const liveLink = {
    id: 'l1',
    shareToken: 'TOK',
    shareUrl: '/a/TOK',
    createdAt: '2026-01-05T12:00:00.000Z',
    viewCount: 0,
    lastViewedAt: null,
    expiresAt: '2030-01-05T12:00:00.000Z',
  };
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;

  const renderReopened = () => {
    apiGet.mockReset().mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/share-token')
          ? { data: { shareToken: 'TOK', shareLinks: [liveLink] } }
          : {
              data: {
                artifact: { visibility: 'private', accessGate: null, commentPolicy: 'none', discoverable: false },
              },
            }
      )
    );
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    const publish = vi.fn().mockResolvedValue(live);
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={publish}
          title="An artifact"
          resolveExisting={() => Promise.resolve(existing)}
          resolvePublished={() => Promise.resolve(live)}
        />
      </Wrapper>
    );
    return publish;
  };

  it('shows the existing private link and its expiry without publishing', async () => {
    const publish = renderReopened();
    const token = (await screen.findByTestId('publish-share-token-url')) as HTMLInputElement;
    expect(token.value).toContain('/a/TOK');
    expect(screen.getByTestId('publish-share-token-expires').textContent).toContain('This link stops working on');
    expect(publish).not.toHaveBeenCalled();
  });

  it('drops the old private link when the owner publishes as a separate page', async () => {
    const publish = renderReopened();
    const fresh: PublishResult = { ...live, publicId: 'new-2', slug: 'my-artifact-2', url: '/p/u/u1/my-artifact-2' };
    publish.mockResolvedValue(fresh);
    apiGet.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/art-1/share-token')
          ? { data: { shareToken: 'TOK', shareLinks: [liveLink] } }
          : url.endsWith('/share-token')
            ? { data: { shareToken: null, shareLinks: [] } }
            : {
                data: {
                  artifact: { visibility: 'private', accessGate: null, commentPolicy: 'none', discoverable: false },
                },
              }
      )
    );
    await screen.findByTestId('publish-share-token-url');
    fireEvent.click(screen.getByTestId('publish-share-republish'));
    fireEvent.click(screen.getByTestId('publish-share-mode-new'));
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/api/publish/new-2/share-token'));
    await screen.findByTestId('publish-share-token-create');
    expect(screen.queryByTestId('publish-share-token-url')).toBeNull();
    expect(screen.queryByTestId('publish-share-token-expires')).toBeNull();
  });

  it('republishes a new version in update mode from the same dialog', async () => {
    const publish = renderReopened();
    await screen.findByTestId('publish-share-token-url');
    fireEvent.click(screen.getByTestId('publish-share-republish'));
    const create = screen.getByTestId('publish-share-create');
    expect(create.textContent).toContain('Publish new version');
    fireEvent.click(create);
    await waitFor(() =>
      expect(publish).toHaveBeenCalledWith('private', { mode: 'update', existingSlug: 'my-artifact' })
    );
  });

  it('does not offer the republish button on a reply, which has no update choice', async () => {
    apiGet.mockReset().mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/share-token')
          ? { data: { shareToken: null } }
          : {
              data: {
                artifact: { visibility: 'public', accessGate: null, commentPolicy: 'none', discoverable: false },
              },
            }
      )
    );
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={vi.fn()}
          title="An answer"
          resolvePublished={() => Promise.resolve({ ...live, visibility: 'public' })}
        />
      </Wrapper>
    );
    await screen.findByTestId('publish-share-url');
    expect(screen.queryByTestId('publish-share-republish')).toBeNull();
  });
});

describe('PublishShareModal - access options match the Live Artifacts badge', () => {
  beforeEach(() => {
    membership.current = { data: [ACME], isLoading: false, isError: false };
  });
  // MUI icons carry their component name as a test id, so this pins which icon each option draws.
  const ICON_TEST_ID: Record<PublishAccess, string> = {
    public: 'PublicIcon',
    passphrase: 'KeyIcon',
    domain: 'DomainIcon',
    organization: 'GroupIcon',
    project: 'FolderIcon',
    private: 'LockIcon',
  };

  const renderModal = (
    props: Partial<React.ComponentProps<typeof PublishShareModal>> = {},
    mode: 'light' | 'dark' = 'light'
  ) =>
    render(
      <QueryClientProvider client={queryClient}>
        <CssVarsProvider theme={appTheme} defaultMode={mode} modeStorageKey={`share-modal-test-${mode}`}>
          <PublishShareModal
            open
            onClose={() => {}}
            publish={noopPublish}
            title="My artifact"
            defaultVisibility="public"
            {...props}
          />
        </CssVarsProvider>
      </QueryClientProvider>
    );

  const expectAccessIcon = (testId: string, access: PublishAccess) => {
    const icon = screen.getByTestId(testId);
    expect(icon.getAttribute('data-access')).toBe(access);
    expect(within(icon).getByTestId(ICON_TEST_ID[access])).toBeTruthy();
    // Tones come from the shared meta, so a gated option stays amber and the rest do not.
    const color = PUBLISH_ACCESS_META[access].color;
    const style = getComputedStyle(icon);
    const expected = color === 'warning' ? 'var(--joy-palette-warning-700)' : `var(--joy-palette-${color}-softColor)`;
    expect(style.color).toBe(expected);
    expect(style.backgroundColor).toBe(`var(--joy-palette-${color}-softBg)`);
    // Joy icons ignore the inherited color unless --Icon-color points at it.
    expect(style.getPropertyValue('--Icon-color')).toBe('currentColor');
  };

  it('draws every visibility and gate option with the badge icon and color', () => {
    renderModal();
    const visibilities = [
      ['public', 'public'],
      ['organization', 'organization'],
      ['private', 'private'],
    ] as const;
    for (const [value, access] of visibilities) expectAccessIcon(`publish-share-visibility-${value}-icon`, access);
    const gates = [
      ['none', 'public'],
      ['passphrase', 'passphrase'],
      ['domain', 'domain'],
    ] as const;
    for (const [value, access] of gates) expectAccessIcon(`publish-share-gate-${value}-icon`, access);
  });

  it('uses the badge chip color for a gated option in dark mode, not the light-mode shade', () => {
    renderModal({}, 'dark');
    expect(getComputedStyle(screen.getByTestId('publish-share-gate-passphrase-icon')).color).toBe(
      'var(--joy-palette-warning-softColor)'
    );
  });

  it('keeps the plain-language titles and the public exposure copy, with no badge word beside them', () => {
    renderModal();
    expect(screen.getByTestId('publish-share-visibility-public').textContent).toContain('Anyone with the link');
    expect(screen.getByTestId('publish-share-visibility-public').textContent).not.toContain('Public');
    expect(screen.getByTestId('publish-share-visibility-organization').textContent).toBe(
      'TeamMembers of Acme, and anyone you send a private link to'
    );
    expect(screen.getByTestId('publish-share-visibility-private').textContent).toBe(
      `Private${PUBLISH_ACCESS_META.private.description}`
    );
    expect(radio('public')?.checked).toBe(true);
    expect(radio('none')?.checked).toBe(true);

    // The exposure copy keeps the Public treatment rather than amber.
    const note = screen.getByTestId('publish-share-public-note');
    expect(note.textContent).toContain('Anyone with the link can view this.');
    expect(within(note).getByTestId('PublicIcon')).toBeTruthy();
  });

  const liveResult = (visibility: PublishVisibility): PublishResult => ({
    publicId: 'live-1',
    url: '/p/u/u1/s',
    tier: 'user',
    scopeId: 'u1',
    slug: 's',
    visibility,
    publishedAt: '2026-01-01T00:00:00.000Z',
  });

  /** Publish at `visibility` onto a record holding `accessGate` and a live private link. */
  const renderSharedWithLink = async (visibility: PublishVisibility, accessGate: unknown = null) => {
    (api.get as unknown as ReturnType<typeof vi.fn>).mockReset().mockImplementation((url: string) =>
      Promise.resolve({
        data: url.endsWith('/share-token') ? { shareToken: 'TOK', shareLinks: [] } : { artifact: { accessGate } },
      })
    );
    apiPatch.mockClear().mockResolvedValue({ data: {} });
    renderModal({ defaultVisibility: visibility, publish: vi.fn().mockResolvedValue(liveResult(visibility)) });
    fireEvent.click(screen.getByTestId('publish-share-create'));
    return screen.findByTestId('publish-share-token-warning');
  };

  it('draws the private-link exposure line in the Public treatment when no gate is stored', async () => {
    const warning = await renderSharedWithLink('private');
    expect(warning.textContent).toBe('Anyone with this link can view without signing in.');
    expect(warning.getAttribute('data-access')).toBe('public');
    expect(within(warning).getByTestId('PublicIcon')).toBeTruthy();
    expect(screen.getByTestId('publish-share-token-label').textContent).toBe(
      'Private link anyone can open, no sign-in'
    );
    expect(screen.getByTestId('publish-share-token-hint').textContent).toContain('without signing in');
  });

  // The server enforces a stored gate on /a/<token> links at every visibility (checkShareGrant).
  it.each([
    ['passphrase', { kind: 'passphrase' }, 'KeyIcon', 'who also has the passphrase'],
    [
      'domain',
      { kind: 'domain', allowedDomains: ['example.com'] },
      'DomainIcon',
      'who signs in with a verified email from an allowed domain',
    ],
  ] as const)(
    'says a private link also needs the stored %s gate, in the gated treatment',
    async (kind, gate, icon, who) => {
      await renderSharedWithLink('private', gate);
      const warning = screen.getByTestId('publish-share-token-warning');
      await waitFor(() => expect(warning.getAttribute('data-access')).toBe(kind));
      expect(warning.textContent).toBe(`Anyone with this link ${who} can view.`);
      expect(within(warning).getByTestId(icon)).toBeTruthy();
      // The theme's light warning text is about 1.4:1 on its soft background; the badge's darker shade is used.
      expect(getComputedStyle(warning).color).toBe('var(--joy-palette-warning-700)');
      const hint = screen.getByTestId('publish-share-token-hint').textContent;
      expect(hint).toContain(`This one opens for anyone you send it to ${who}.`);
      expect(hint).not.toContain('without signing in');
      expect(screen.getByTestId('publish-share-token-label').textContent).toBe('Private link');
    }
  );

  it('switches the private-link note to the gate once one is applied live', async () => {
    const warning = await renderSharedWithLink('public');
    expect(warning.getAttribute('data-access')).toBe('public');
    fireEvent.click(radio('passphrase')!);
    fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'correct horse' } });
    fireEvent.click(screen.getByTestId('publish-share-gate-apply'));
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('passphrase')
    );
    expect(screen.getByTestId('publish-share-token-hint').textContent).toContain(
      'already opens for anyone who also has the passphrase.'
    );
  });

  it('returns the private-link note to the open treatment, and offers the embed editor again, once the gate is cleared live', async () => {
    await renderSharedWithLink('public', { kind: 'passphrase' });
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('passphrase')
    );
    expect(screen.queryByTestId('publish-share-embed-section')).toBeNull();
    fireEvent.click(radio('none')!);
    fireEvent.click(screen.getByTestId('publish-share-gate-apply'));
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('public')
    );
    expect(screen.getByTestId('publish-share-token-warning').textContent).toBe(
      'Anyone with this link can view without signing in.'
    );
    expect(screen.getByTestId('publish-share-embed-section')).toBeTruthy();
  });

  it('labels the create-link button for a gated page', async () => {
    (api.get as unknown as ReturnType<typeof vi.fn>).mockReset().mockImplementation((url: string) =>
      Promise.resolve({
        data: url.endsWith('/share-token')
          ? { shareToken: null, shareLinks: [] }
          : { artifact: { accessGate: { kind: 'passphrase' } } },
      })
    );
    renderModal({ defaultVisibility: 'private', publish: vi.fn().mockResolvedValue(liveResult('private')) });
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-create').textContent).toBe('Create private link')
    );
  });

  describe('private link expiry', () => {
    const mintCalls = () =>
      (api.post as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(([url]) =>
        String(url).endsWith('/share-token')
      );

    const openPrivateLinkSection = async () => {
      (api.get as unknown as ReturnType<typeof vi.fn>).mockReset().mockImplementation((url: string) =>
        Promise.resolve({
          data: url.endsWith('/share-token') ? { shareToken: null, shareLinks: [] } : { artifact: {} },
        })
      );
      (api.post as unknown as ReturnType<typeof vi.fn>).mockReset().mockResolvedValue({
        data: { id: 'l1', shareToken: 'TOK', shareUrl: '/a/TOK', shareLinks: [] },
      });
      renderModal({ defaultVisibility: 'private', publish: vi.fn().mockResolvedValue(liveResult('private')) });
      fireEvent.click(screen.getByTestId('publish-share-create'));
      return screen.findByTestId('publish-share-token-create');
    };

    it('labels the select as the new link expiry before a link exists, defaults to no expiry and sends none', async () => {
      const create = await openPrivateLinkSection();
      expect(screen.getByTestId('publish-share-token-expiry-label').textContent).toBe('Link expiry');
      fireEvent.click(create);
      await waitFor(() => expect(mintCalls()).toHaveLength(1));
      expect(mintCalls()[0][1]).not.toHaveProperty('expiresAt');
      expect((await screen.findByTestId('publish-share-token-expires')).textContent).toBe('This link does not expire.');
      expect(screen.getByTestId('publish-share-token-expiry-label').textContent).toBe('Expiry for a regenerated link');
    });

    it('sends an expiry one day out when 1 day is chosen, and shows it', async () => {
      const create = await openPrivateLinkSection();
      fireEvent.click(within(screen.getByTestId('publish-share-token-expiry')).getByRole('combobox'));
      fireEvent.click(await screen.findByTestId('publish-share-token-expiry-1d'));
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      (api.post as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        data: { id: 'l1', shareToken: 'TOK', shareUrl: '/a/TOK', shareLinks: [{ id: 'l1', expiresAt }] },
      });
      fireEvent.click(create);
      await waitFor(() => expect(mintCalls()).toHaveLength(1));
      const sent = Date.parse((mintCalls()[0][1] as { expiresAt: string }).expiresAt);
      expect(Math.abs(sent - Date.parse(expiresAt))).toBeLessThan(60_000);
      expect((await screen.findByTestId('publish-share-token-expires')).textContent).toContain('stops working on');
    });
  });
});

describe('PublishShareModal - a refused publish shows the server reason', () => {
  const refusal = (status: number, data: Record<string, unknown>) => {
    const error = new AxiosError('Request failed');
    error.response = { status, data } as AxiosError['response'];
    return error;
  };

  afterEach(() => {
    vi.mocked(toast.error).mockClear();
  });

  it.each([
    {
      status: 429,
      data: {
        error: "You've published a lot today. Try again in 42 minutes.",
        code: 'publish_rate_limited',
        retryAfter: 2520,
      },
    },
    { status: 413, data: { error: 'Publish storage quota reached', code: 'quota_bytes_exceeded' } },
  ])('toasts the $status message rather than a generic failure', async ({ status, data }) => {
    const publish = vi.fn().mockRejectedValue(refusal(status, data));
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={publish} title="My artifact" defaultVisibility="private" />
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('publish-share-create'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(data.error));
    expect(screen.queryByTestId('publish-share-url')).toBeNull();
  });
});

/**
 * A gate stored on a private or team page is enforced only on its private links, and the server
 * refuses to revoke the last link while it stands. The dialog shows that gate and offers the same
 * confirmed Clear as the Live Artifacts sharing panel, so a refused Revoke has a way forward.
 */
describe('PublishShareModal - clearing a gate stored on a non-public page', () => {
  beforeEach(() => {
    membership.current = { data: [ACME], isLoading: false, isError: false };
  });
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  const REFUSAL = "This share link is the only thing enforcing the artifact's access gate - clear it first";
  const orphanRefusal = () =>
    Object.assign(new Error('Request failed with status code 400'), {
      isAxiosError: true,
      response: { status: 400, data: { error: REFUSAL, code: 'REVOKE_WOULD_ORPHAN_GATE' } },
    });
  const publication = (visibility: PublishVisibility): PublishResult => ({
    publicId: 'pub-1',
    url: '/p/u/u1/s',
    tier: visibility === 'organization' ? 'organization' : 'user',
    scopeId: 'u1',
    slug: 's',
    visibility,
    publishedAt: '2026-01-01T00:00:00.000Z',
  });

  /** A record that behaves like the server: Revoke is refused while a gate is stored, a null PATCH clears it. */
  const fakeServer = (
    visibility: PublishVisibility,
    initialGate: unknown,
    { seedFails = false }: { seedFails?: boolean } = {}
  ) => {
    const record = { gate: initialGate, link: 'TOK' as string | null };
    let recordReads = 0;
    apiGet.mockReset().mockImplementation((url: string) => {
      if (url.endsWith('/share-token')) return Promise.resolve({ data: { shareToken: record.link, shareLinks: [] } });
      recordReads += 1;
      if (seedFails && recordReads === 1) return Promise.reject(new Error('Record unavailable'));
      return Promise.resolve({ data: { artifact: { visibility, accessGate: record.gate } } });
    });
    apiPatch.mockReset().mockImplementation((_url: string, body: { accessGate?: unknown }) => {
      if (body.accessGate === null) record.gate = null;
      return Promise.resolve({ data: {} });
    });
    apiDelete.mockReset().mockImplementation(() => {
      if (record.gate) return Promise.reject(orphanRefusal());
      record.link = null;
      return Promise.resolve({ data: {} });
    });
    apiPost.mockReset().mockResolvedValue({ data: {} });
    return record;
  };

  const renderOpen = (
    visibility: PublishVisibility,
    props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}
  ) =>
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={vi.fn().mockResolvedValue(publication(visibility))}
          title="My artifact"
          defaultVisibility={visibility}
          {...props}
        />
      </Wrapper>
    );

  /** Publish at `visibility`, then wait for the private link to be on screen. */
  const renderShared = async (visibility: PublishVisibility = 'private') => {
    renderOpen(visibility);
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-token-url');
  };

  const clickClear = () => fireEvent.click(screen.getByTestId('publish-share-gate-clear'));
  const confirmClear = () => fireEvent.click(screen.getByTestId('confirmation-confirm-btn'));
  const gateWrites = () => apiPatch.mock.calls.filter(([, body]) => 'accessGate' in (body ?? {}));

  let invalidate: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.warning).mockClear();
    invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  });
  afterEach(() => {
    invalidate.mockRestore();
  });

  it.each([
    ['private', 'The page itself, not a private link, still opens only for you.'],
    ['organization', 'Team members who open the page itself, not a private link, are not asked for it.'],
  ] as const)(
    'shows the stored gate and a Clear action on a %s page, before any revoke',
    async (visibility, sentence) => {
      fakeServer(visibility, { kind: 'passphrase' });
      await renderShared(visibility);

      const note = await screen.findByTestId('publish-share-stored-gate');
      expect(note.textContent).toContain('Passphrase gate');
      expect(note.textContent).toContain('Private links to this page need the passphrase.');
      expect(note.textContent).toContain(sentence);
      expect(screen.getByTestId('publish-share-stored-gate-revoke-note').textContent).toContain('cleared');
      expect(screen.getByTestId('publish-share-gate-clear')).toBeTruthy();
      expect(apiDelete).not.toHaveBeenCalled();
    }
  );

  it('shows a stored domain gate with the domain wording', async () => {
    fakeServer('private', { kind: 'domain', allowedDomains: ['example.com'] });
    await renderShared();

    const note = await screen.findByTestId('publish-share-stored-gate');
    expect(note.textContent).toContain('Email domain gate');
    expect(note.textContent).toContain('Private links to this page need a verified email from an allowed domain.');
  });

  it('offers no Clear action when no gate is stored', async () => {
    fakeServer('private', null);
    await renderShared();

    await waitFor(() => expect(screen.getByTestId('publish-share-token-label').textContent).toContain('no sign-in'));
    expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull();
    expect(screen.queryByTestId('publish-share-gate-clear')).toBeNull();
  });

  it('offers no Clear action on a public page, where the gate editor is already on screen', async () => {
    fakeServer('public', { kind: 'passphrase' });
    await renderShared('public');

    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('passphrase')
    );
    expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull();
    expect(screen.queryByTestId('publish-share-gate-clear')).toBeNull();
  });

  it('refused revoke -> clear offered -> clear -> the retried revoke succeeds', async () => {
    fakeServer('private', { kind: 'passphrase' });
    await renderShared();
    await screen.findByTestId('publish-share-stored-gate');
    expect(screen.getByTestId('publish-share-token-label').textContent).toBe('Private link');

    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REFUSAL));
    expect(screen.getByTestId('publish-share-token-url')).toBeTruthy();
    expect(screen.getByTestId('publish-share-gate-clear')).toBeTruthy();

    screen.getByTestId('publish-share-gate-clear').focus();
    clickClear();
    // Asks first: nothing is written until the owner confirms.
    expect(screen.getByTestId('confirmation-dialog')).toBeTruthy();
    expect(gateWrites()).toHaveLength(0);
    confirmClear();

    await waitFor(() => expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { accessGate: null }));
    await waitFor(() => expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull());
    expect(screen.queryByTestId('confirmation-dialog')).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('Gate cleared - private links no longer ask for it');

    // The gated copy gives way to the ungated state.
    expect(screen.getByTestId('publish-share-token-label').textContent).toBe(
      'Private link anyone can open, no sign-in'
    );
    expect(screen.getByTestId('publish-share-token-hint').textContent).not.toContain('passphrase');
    const warning = screen.getByTestId('publish-share-token-warning');
    expect(warning.textContent).toBe('Anyone with this link can view without signing in.');
    expect(warning.getAttribute('data-access')).toBe('public');
    expect(screen.getByTestId('publish-share-visibility-private').textContent).not.toContain('passphrase');

    // The Live Artifacts row badge is refreshed by a list refetch.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['published-artifacts', 'mine'] });
    // The Clear button is gone, so focus lands on the action the owner was after.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('publish-share-token-revoke')));

    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));
    await waitFor(() => expect(screen.queryByTestId('publish-share-token-url')).toBeNull());
    expect(screen.getByTestId('publish-share-token-create')).toBeTruthy();
    expect(apiDelete).toHaveBeenCalledTimes(2);
  });

  it('keeps the gate and the refusal in place when the clear fails, and says why', async () => {
    fakeServer('private', { kind: 'domain', allowedDomains: ['example.com'] });
    await renderShared();
    await screen.findByTestId('publish-share-stored-gate');
    apiPatch.mockReset().mockRejectedValue(new Error('Network down'));

    clickClear();
    confirmClear();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Network down'));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirmation-dialog')).toBeNull();
    expect(screen.getByTestId('publish-share-stored-gate')).toBeTruthy();
    expect(screen.getByTestId('publish-share-token-label').textContent).toBe('Private link');
    expect(screen.getByTestId('publish-share-token-warning').getAttribute('data-access')).toBe('domain');
    expect(invalidate).not.toHaveBeenCalled();

    // Still refused, and still clearable.
    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REFUSAL));
    expect(screen.getByTestId('publish-share-token-url')).toBeTruthy();
    expect((screen.getByTestId('publish-share-gate-clear') as HTMLButtonElement).disabled).toBe(false);
  });

  it('sends nothing when the owner cancels the confirmation', async () => {
    fakeServer('private', { kind: 'passphrase' });
    await renderShared();
    await screen.findByTestId('publish-share-stored-gate');

    clickClear();
    fireEvent.click(screen.getByTestId('confirmation-cancel-btn'));

    expect(screen.queryByTestId('confirmation-dialog')).toBeNull();
    expect(gateWrites()).toHaveLength(0);
    expect(screen.getByTestId('publish-share-stored-gate')).toBeTruthy();
  });

  it('learns the stored gate from a refused revoke when the first record read failed', async () => {
    fakeServer('private', { kind: 'passphrase' }, { seedFails: true });
    await renderShared();
    // The seed read failed, so the dialog cannot say what is stored and has nothing to clear yet.
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull();

    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REFUSAL));
    const note = await screen.findByTestId('publish-share-stored-gate');
    expect(note.textContent).toContain('Passphrase gate');
    clickClear();
    expect(screen.getByTestId('confirmation-dialog').textContent).toContain('cannot be recovered');
  });

  it('does not re-read the record after a failure that was not the gate refusal', async () => {
    fakeServer('private', { kind: 'passphrase' });
    await renderShared();
    await screen.findByTestId('publish-share-stored-gate');
    const recordReads = () => apiGet.mock.calls.filter(([url]) => String(url).endsWith('/pub-1')).length;
    const before = recordReads();
    apiDelete.mockReset().mockRejectedValue(new Error('Network down'));

    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Network down'));
    expect(recordReads()).toBe(before);
  });

  it('starts the Access choice open after a clear, not on the gate it was seeded from', async () => {
    fakeServer('private', { kind: 'passphrase' });
    renderOpen('private', { resolvePublished: () => Promise.resolve(publication('private')) });
    await screen.findByTestId('publish-share-stored-gate');

    clickClear();
    confirmClear();
    await waitFor(() => expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull());
    fireEvent.click(screen.getByTestId('publish-share-visibility-public'));

    await screen.findByTestId('publish-share-gate');
    expect(radio('none')?.checked).toBe(true);
    expect(radio('passphrase')?.checked).toBe(false);
    expect(screen.queryByTestId('publish-share-gate-apply')).toBeNull();
  });

  // The confirmation is the editor's own, so what the owner reads before clearing cannot drift apart.
  it.each([
    ['passphrase', { kind: 'passphrase' }],
    ['domain', { kind: 'domain', allowedDomains: ['example.com'] }],
  ] as const)('shows the same %s gate note and confirmation as the sharing panel editor', async (_kind, gate) => {
    render(
      <Wrapper>
        <AccessGateEditor publicId="pub-1" visibility="private" initialGate={gate} />
      </Wrapper>
    );
    const editorNote = screen.getByTestId('manage-gate-private-link-note').textContent;
    fireEvent.click(screen.getByTestId('manage-gate-clear'));
    const editorDialog = screen.getByTestId('confirmation-dialog').textContent;
    expect(editorDialog).toContain('Clear access gate');
    cleanup();

    fakeServer('private', gate);
    await renderShared();
    const modalNote = await screen.findByTestId('publish-share-stored-gate');
    expect(modalNote.textContent).toContain(editorNote);
    clickClear();

    expect(screen.getByTestId('confirmation-dialog').textContent).toBe(editorDialog);
  });

  it('sends one clear when the confirm button is pressed twice', async () => {
    fakeServer('private', { kind: 'passphrase' });
    await renderShared();
    await screen.findByTestId('publish-share-stored-gate');
    let finishWrite: () => void = () => {};
    apiPatch.mockReset().mockImplementation(
      () =>
        new Promise(resolve => {
          finishWrite = () => resolve({ data: {} });
        })
    );

    clickClear();
    confirmClear();
    confirmClear();
    await act(async () => finishWrite());

    await waitFor(() => expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull());
    expect(gateWrites()).toHaveLength(1);
  });

  it('keeps a clear that landed while the record was being re-read after a refusal', async () => {
    fakeServer('private', { kind: 'passphrase' });
    await renderShared();
    await screen.findByTestId('publish-share-stored-gate');
    // The re-read a refusal starts stays out until after the clear, then answers with the old gate.
    let answerRead: () => void = () => {};
    const getShareToken = apiGet.getMockImplementation()!;
    apiGet.mockImplementation((url: string) =>
      url.endsWith('/share-token')
        ? getShareToken(url)
        : new Promise(resolve => {
            answerRead = () =>
              resolve({ data: { artifact: { visibility: 'private', accessGate: { kind: 'passphrase' } } } });
          })
    );

    fireEvent.click(screen.getByTestId('publish-share-token-revoke'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REFUSAL));
    clickClear();
    confirmClear();
    await waitFor(() => expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull());

    await act(async () => answerRead());
    expect(screen.queryByTestId('publish-share-stored-gate')).toBeNull();
    expect(screen.getByTestId('publish-share-token-label').textContent).toBe(
      'Private link anyone can open, no sign-in'
    );
  });
});

/** A shared non-public option's hint is two sentences: who the page is for, then what its private links need. */
describe('PublishShareModal - non-public option hints once shared', () => {
  beforeEach(() => {
    membership.current = { data: [ACME], isLoading: false, isError: false };
  });
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  const PRIVATE = 'Only you, and anyone you send a private link to';
  const TEAM = 'Members of Acme, and anyone you send a private link to';
  const PASSPHRASE = 'Private links open only for viewers who also have the passphrase.';
  const DOMAIN = 'Private links open only for viewers who sign in with a verified email from an allowed domain.';
  const UNKNOWN = 'Private-link access depends on its access settings.';
  beforeEach(() => vi.mocked(toast.warning).mockClear());

  const renderSharedWith = async (visibility: PublishVisibility, gate: unknown, { seedFails = false } = {}) => {
    apiGet.mockReset().mockImplementation((url: string) => {
      if (url.endsWith('/share-token')) return Promise.resolve({ data: { shareToken: null, shareLinks: [] } });
      if (seedFails) return Promise.reject(new Error('Record unavailable'));
      return Promise.resolve({ data: { artifact: { visibility, accessGate: gate } } });
    });
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={vi.fn().mockResolvedValue({
            publicId: 'pub-1',
            url: '/p/u/u1/s',
            tier: visibility === 'organization' ? 'organization' : 'user',
            scopeId: visibility === 'organization' ? 'org-1' : 'u1',
            slug: 's',
            visibility,
            publishedAt: '2026-01-01T00:00:00.000Z',
          })}
          title="My artifact"
          defaultVisibility={visibility}
        />
      </Wrapper>
    );
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-token-create');
  };
  const hint = (value: string) => screen.getByTestId(`publish-share-visibility-${value}-hint`).textContent;

  it.each([
    ['passphrase', { kind: 'passphrase' }, PASSPHRASE],
    ['domain', { kind: 'domain', allowedDomains: ['example.com'] }, DOMAIN],
  ] as const)('ends the Private and Team hints before naming the stored %s gate', async (_kind, gate, sentence) => {
    await renderSharedWith('organization', gate);
    await waitFor(() => expect(hint('private')).toBe(`${PRIVATE}. ${sentence}`));
    expect(hint('organization')).toBe(`${TEAM}. ${sentence}`);
    expect(hint('public')).toBe('Anyone you send the link to can view it');
  });

  it('ends the Private hint before saying a record that could not be read leaves access unknown', async () => {
    await renderSharedWith('private', null, { seedFails: true });
    await waitFor(() => expect(toast.warning).toHaveBeenCalled());
    expect(hint('private')).toBe(`${PRIVATE}. ${UNKNOWN}`);
  });

  it('adds nothing to the Private hint when no gate is stored', async () => {
    await renderSharedWith('private', null);
    await waitFor(() =>
      expect(screen.getByTestId('publish-share-token-create').textContent).toContain('anyone can open')
    );
    expect(hint('private')).toBe(PRIVATE);
  });
});

describe('PublishShareModal - helper text contrast', () => {
  /** Helper text is dimmed by a theme text token, never `opacity`, which stacks on the token and drops it below AA. */
  const expectTokenDimmed = (el: HTMLElement, token: 'secondary' | 'tertiary') => {
    const style = getComputedStyle(el);
    expect(['', '1']).toContain(style.opacity);
    expect(style.color).toContain(`--joy-palette-text-${token}`);
  };

  const renderModal = (props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}) =>
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={noopPublish}
          title="My artifact"
          defaultVisibility="public"
          {...props}
        />
      </Wrapper>
    );

  it('dims the intro, option hints and toggle explanations with a text token, not opacity', async () => {
    renderModal({
      resolveExisting: () =>
        Promise.resolve({
          title: 'My artifact',
          versionsCount: 2,
          slug: 's',
          visibility: 'public',
          commentPolicy: 'open',
        }),
    });
    await screen.findByTestId('publish-share-mode-update');

    expectTokenDimmed(screen.getByTestId('publish-share-intro'), 'secondary');
    expectTokenDimmed(screen.getByText(/Currently 2 versions/), 'tertiary');
    expectTokenDimmed(screen.getByTestId('publish-share-gate-preserved'), 'tertiary');
    expectTokenDimmed(
      within(screen.getByTestId('publish-share-visibility-public')).getByText(/Anyone you send the link to/),
      'tertiary'
    );
    expectTokenDimmed(screen.getByText('Viewers just open the link'), 'tertiary');
    expectTokenDimmed(
      within(screen.getByTestId('publish-share-discoverable-text')).getByText(/Off by default/),
      'tertiary'
    );
    expectTokenDimmed(screen.getByText(/Viewers can leave feedback/), 'tertiary');

    fireEvent.click(radio('passphrase')!);
    expectTokenDimmed(screen.getByText(/Share it however you like/), 'tertiary');
    fireEvent.click(radio('domain')!);
    expectTokenDimmed(screen.getByText(/Viewers sign in \(or sign up free\)/), 'tertiary');
  });

  it('dims the shared-phase intro and private-link hint with a text token, not opacity', async () => {
    (api.get as unknown as ReturnType<typeof vi.fn>).mockReset().mockImplementation((url: string) =>
      Promise.resolve({
        data: url.endsWith('/share-token') ? { shareToken: 'TOK', shareLinks: [] } : { artifact: { accessGate: null } },
      })
    );
    renderModal({
      defaultVisibility: 'private',
      publish: vi.fn().mockResolvedValue({
        publicId: 'live-1',
        url: '/p/u/u1/s',
        tier: 'user',
        scopeId: 'u1',
        slug: 's',
        visibility: 'private',
        publishedAt: '2026-01-01T00:00:00.000Z',
      }),
    });
    fireEvent.click(screen.getByTestId('publish-share-create'));
    const hint = await screen.findByTestId('publish-share-token-hint');

    expectTokenDimmed(hint, 'tertiary');
    expectTokenDimmed(screen.getByTestId('publish-share-intro'), 'secondary');
  });
});

describe('PublishShareModal - standing permission for agent updates', () => {
  const live: PublishResult = {
    publicId: 'live-2',
    url: '/p/r/live-2',
    tier: 'user',
    scopeId: 'u1',
    slug: 'r-live-2',
    visibility: 'organization',
    publishedAt: '2026-01-01T00:00:00.000Z',
  };
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  const apiPut = api.put as unknown as ReturnType<typeof vi.fn>;
  const permissionUrl = '/api/v1/published-pages/live-2/agent-permission';
  const toggle = () => screen.getByTestId('publish-share-agent-updates-toggle') as HTMLInputElement;

  const manageState = (agentUpdatePermission: { visibility: string } | null) => ({
    data: {
      artifact: {
        visibility: 'organization',
        accessGate: null,
        commentPolicy: 'none',
        discoverable: false,
        agentUpdatePermission,
      },
    },
  });
  // `seed` answers every manage-state read after the reopen's own, which is the share dialog's seed read.
  const renderWithGrant = async (
    agentUpdatePermission: { visibility: string } | null,
    seed: () => Promise<unknown> = () => Promise.resolve(manageState(agentUpdatePermission))
  ) => {
    let manageReads = 0;
    apiGet.mockReset().mockImplementation((url: string) => {
      if (url.endsWith('/share-token')) return Promise.resolve({ data: { shareToken: null } });
      return manageReads++ === 0 ? Promise.resolve(manageState(agentUpdatePermission)) : seed();
    });
    apiPut.mockReset().mockResolvedValue({ data: {} });
    apiDelete.mockReset().mockResolvedValue({ data: {} });
    const view = render(modal(true));
    await screen.findByTestId('publish-share-url');
    return view;
  };
  const modal = (open: boolean) => (
    <Wrapper>
      <PublishShareModal
        open={open}
        onClose={() => {}}
        publish={vi.fn()}
        title="A page"
        resolvePublished={() => Promise.resolve(live)}
      />
    </Wrapper>
  );

  it('is not offered before the page is published', () => {
    render(
      <Wrapper>
        <PublishShareModal open onClose={() => {}} publish={noopPublish} title="Draft" />
      </Wrapper>
    );
    expect(screen.queryByTestId('publish-share-agent-updates-toggle')).toBeNull();
  });

  it('turning it on grants at the current visibility', async () => {
    await renderWithGrant(null);
    expect(toggle().checked).toBe(false);
    fireEvent.click(toggle());
    await waitFor(() => expect(apiPut).toHaveBeenCalledWith(permissionUrl));
    expect(toggle().checked).toBe(true);
  });

  it('turning it off revokes', async () => {
    await renderWithGrant({ visibility: 'organization' });
    await waitFor(() => expect(toggle().checked).toBe(true));
    fireEvent.click(toggle());
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith(permissionUrl));
    expect(toggle().checked).toBe(false);
  });

  it('shows the switch on while the write is out, then rolls back and says so when it fails', async () => {
    await renderWithGrant(null);
    let reject!: (e: Error) => void;
    apiPut.mockReturnValueOnce(new Promise((_, r) => (reject = r)));
    fireEvent.click(toggle());
    expect(toggle().checked).toBe(true);
    await act(async () => reject(new Error('nope')));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to update agent permission'));
    expect(toggle().checked).toBe(false);
  });

  it('keeps a toggle made before the seed read came back', async () => {
    let answerSeed!: () => void;
    const seedRead = new Promise(resolve => (answerSeed = () => resolve(manageState(null))));
    await renderWithGrant(null, () => seedRead);
    fireEvent.click(toggle());
    await waitFor(() => expect(apiPut).toHaveBeenCalledWith(permissionUrl));
    await act(async () => answerSeed());
    expect(toggle().checked).toBe(true);
  });

  it('pauses a grant when the visibility changes in the same session', async () => {
    await renderWithGrant({ visibility: 'organization' });
    await waitFor(() => expect(toggle().checked).toBe(true));
    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/live-2', { visibility: 'private' })
    );
    expect(toggle().checked).toBe(false);
    expect(screen.getByTestId('publish-share-agent-updates-text').textContent).toContain('Paused');
  });

  // The first read after the reopen is the seed; every later one is the read-back after a mint.
  const grantThen = (afterMint: { visibility: string } | null) => {
    let reads = 0;
    return () => Promise.resolve(manageState(reads++ === 0 ? { visibility: 'organization' } : afterMint));
  };
  const mintLink = async () => {
    apiPost.mockResolvedValueOnce({ data: { shareToken: 'TOK', shareUrl: '/a/TOK', id: 'l1', shareLinks: [] } });
    fireEvent.click(await screen.findByTestId('publish-share-token-create'));
    await waitFor(() => expect(screen.getByTestId('publish-share-token-url')).toBeTruthy());
  };

  it('turns off when the server cleared the grant on a share link mint', async () => {
    await renderWithGrant({ visibility: 'organization' }, grantThen(null));
    await waitFor(() => expect(toggle().checked).toBe(true));
    await mintLink();
    await waitFor(() => expect(toggle().checked).toBe(false));
  });

  it('stays on when the server kept the grant on a share link mint', async () => {
    await renderWithGrant({ visibility: 'organization' }, grantThen({ visibility: 'organization' }));
    await waitFor(() => expect(toggle().checked).toBe(true));
    await mintLink();
    await waitFor(() =>
      expect(apiGet.mock.calls.filter(([url]) => !String(url).endsWith('/share-token'))).toHaveLength(3)
    );
    expect(toggle().checked).toBe(true);
  });

  // Seed read grants at organization; the post-mint read waits on `answer`; any later read has no grant.
  const heldMintRead = () => {
    let answer!: () => void;
    let reads = 0;
    const held = new Promise(resolve => (answer = () => resolve(manageState({ visibility: 'organization' }))));
    const seed = () => {
      reads += 1;
      if (reads === 1) return Promise.resolve(manageState({ visibility: 'organization' }));
      return reads === 2 ? held : Promise.resolve(manageState(null));
    };
    return { seed, answer: () => answer() };
  };

  it('keeps a flip made while the post-mint read was out', async () => {
    const { seed, answer } = heldMintRead();
    await renderWithGrant({ visibility: 'organization' }, seed);
    await waitFor(() => expect(toggle().checked).toBe(true));
    await mintLink();
    fireEvent.click(toggle());
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith(permissionUrl));
    await act(async () => answer());
    expect(toggle().checked).toBe(false);
  });

  it('drops a post-mint read that a reopen overtook', async () => {
    const { seed, answer } = heldMintRead();
    const { rerender } = await renderWithGrant({ visibility: 'organization' }, seed);
    await waitFor(() => expect(toggle().checked).toBe(true));
    await mintLink();
    rerender(modal(false));
    rerender(modal(true));
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(toggle().checked).toBe(false));
    await act(async () => answer());
    expect(toggle().checked).toBe(false);
  });

  it("shows the server's reason when it refuses a grant", async () => {
    await renderWithGrant(null);
    apiPut.mockRejectedValueOnce(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status: 404, data: { error: 'Only the page owner can allow agent updates' } },
      })
    );
    fireEvent.click(toggle());
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only the page owner can allow agent updates'));
    expect(toggle().checked).toBe(false);
  });

  it('shows a grant from another visibility as paused, not on', async () => {
    await renderWithGrant({ visibility: 'private' });
    await waitFor(() => expect(screen.getByTestId('publish-share-agent-updates-text').textContent).toContain('Paused'));
    expect(toggle().checked).toBe(false);
  });
});

describe('PublishShareModal agent permission view lifetime', () => {
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  const apiPut = api.put as unknown as ReturnType<typeof vi.fn>;
  const page = (publicId: string): PublishResult => ({
    publicId,
    url: `/p/o/team/${publicId}`,
    tier: 'organization',
    scopeId: 'team',
    slug: publicId,
    visibility: 'organization',
    publishedAt: '2026-01-01T00:00:00.000Z',
  });
  const grant = { visibility: 'organization' };
  const grants = new Map<string, { visibility: string } | null>();
  const toggle = () => screen.getByTestId('publish-share-agent-updates-toggle') as HTMLInputElement;
  const view = (open: boolean, publicId: string) => (
    <Wrapper>
      <PublishShareModal
        open={open}
        onClose={() => {}}
        publish={noopPublish}
        title={publicId}
        resolvePublished={() => Promise.resolve(page(publicId))}
      />
    </Wrapper>
  );
  beforeEach(() => {
    grants.clear();
    grants.set('page-a', grant);
    grants.set('page-b', null);
    apiGet.mockReset().mockImplementation(async (url: string) => ({
      data: url.endsWith('/share-token')
        ? { shareToken: null, shareLinks: [] }
        : {
            artifact: {
              visibility: 'organization',
              accessGate: null,
              commentPolicy: 'none',
              discoverable: false,
              agentUpdatePermission: grants.get(url.split('/').at(-1) ?? '') ?? null,
            },
          },
    }));
    apiPutReset();
    apiDelete.mockReset().mockResolvedValue({ data: {} });
    apiPost.mockReset().mockResolvedValue({ data: {} });
  });
  const apiPutReset = () => apiPut.mockReset().mockResolvedValue({ data: {} });
  afterEach(() => {
    cleanup();
  });

  it('does not restore page A permission into page B when an old revoke fails', async () => {
    const held = Promise.withResolvers<{ data: object }>();
    apiDelete.mockReturnValueOnce(held.promise);
    const { rerender } = render(view(true, 'page-a'));
    await waitFor(() => expect(toggle()).toBeChecked());
    fireEvent.click(toggle());
    await waitFor(() => expect(apiDelete).toHaveBeenCalledWith('/api/v1/published-pages/page-a/agent-permission'));
    rerender(view(false, 'page-a'));
    rerender(view(true, 'page-b'));
    await waitFor(() =>
      expect((screen.getByTestId('publish-share-url') as HTMLInputElement).value).toContain('page-b')
    );
    expect(toggle()).not.toBeChecked();
    await act(async () => held.reject(new Error('late page A refusal')));
    expect(toggle()).not.toBeChecked();
  });

  it.each(['resolve', 'reject'] as const)('keeps page B pending when page A %s settles', async settle => {
    const a = Promise.withResolvers<{ data: object }>();
    const b = Promise.withResolvers<{ data: object }>();
    apiDelete.mockReturnValueOnce(a.promise);
    apiPut.mockReturnValueOnce(b.promise);
    const { rerender } = render(view(true, 'page-a'));
    await waitFor(() => expect(toggle()).toBeChecked());
    fireEvent.click(toggle());
    await waitFor(() => expect(apiDelete).toHaveBeenCalled());
    rerender(view(false, 'page-a'));
    rerender(view(true, 'page-b'));
    await waitFor(() =>
      expect((screen.getByTestId('publish-share-url') as HTMLInputElement).value).toContain('page-b')
    );
    fireEvent.click(toggle());
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/api/v1/published-pages/page-b/agent-permission'));
    expect(toggle()).toBeDisabled();
    await act(async () => {
      if (settle === 'resolve') a.resolve({ data: {} });
      else a.reject(new Error('old refusal'));
    });
    expect(toggle()).toBeDisabled();
    await act(async () => b.resolve({ data: {} }));
    await waitFor(() => expect(toggle()).not.toBeDisabled());
  });

  it('does not read page A permission into page B when the old mint finishes after reopen', async () => {
    const held = Promise.withResolvers<{ data: object }>();
    apiPost.mockReturnValueOnce(held.promise);
    const { rerender } = render(view(true, 'page-a'));
    await waitFor(() => expect(toggle()).toBeChecked());
    fireEvent.click(screen.getByTestId('publish-share-token-create'));
    await waitFor(() => expect(apiPost).toHaveBeenCalled());
    const readsOfA = () => apiGet.mock.calls.filter(([url]) => url === '/api/publish/artifacts/page-a').length;
    rerender(view(false, 'page-a'));
    rerender(view(true, 'page-b'));
    await waitFor(() =>
      expect((screen.getByTestId('publish-share-url') as HTMLInputElement).value).toContain('page-b')
    );
    expect(toggle()).not.toBeChecked();
    const before = readsOfA();
    await act(async () => held.resolve({ data: { shareToken: 'OLD_A_TOKEN', id: 'link-a', shareLinks: [] } }));
    expect(readsOfA()).toBe(before);
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByTestId('publish-share-token-url')).toBeNull();
  });
});

describe('PublishShareModal - Show in Explore', () => {
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  const exploreToggle = () => screen.getByTestId('publish-share-explore-listing-toggle') as HTMLInputElement;
  const helper = () => screen.getByTestId('publish-share-explore-listing-helper').textContent;
  const listedPatch = (listedInExplore: boolean) =>
    expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore });

  beforeEach(() => {
    userState.currentUser = { id: 'me' };
    apiGet.mockReset().mockResolvedValue({ data: {} });
    apiPatch.mockReset().mockResolvedValue({ data: {} });
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
  });

  const renderModal = (props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}) => {
    const publish = vi.fn().mockResolvedValue({ publicId: 'pub-1', url: '/p/u/me/s', tier: 'user' });
    render(
      <Wrapper>
        <PublishShareModal
          open
          onClose={() => {}}
          publish={publish}
          title="My artifact"
          defaultVisibility="public"
          {...props}
        />
      </Wrapper>
    );
    return publish;
  };

  it('is off by default and sits directly under the search-engine switch', () => {
    renderModal();
    expect(exploreToggle().checked).toBe(false);
    expect(exploreToggle().disabled).toBe(false);
    const discoverable = screen.getByTestId('publish-share-discoverable-text');
    const explore = screen.getByTestId('publish-share-explore-listing-control');
    expect(discoverable.compareDocumentPosition(explore) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('stays visible but disabled for a private page, saying what would make it eligible', () => {
    renderModal({ defaultVisibility: 'private' });
    expect(exploreToggle().disabled).toBe(true);
    expect(helper()).toBe('Make the page public with no passphrase to show it in Explore.');
  });

  it('holds the choice until publishing, then lists the page', async () => {
    renderModal();
    fireEvent.click(exploreToggle());
    expect(apiPatch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() => listedPatch(true));
    expect(toast.success).toHaveBeenCalledWith('Listed in Explore');
  });

  it('drops a held choice when a gate is picked, and publishes unlisted', async () => {
    renderModal();
    fireEvent.click(exploreToggle());
    fireEvent.click(radio('passphrase')!);
    expect(exploreToggle().checked).toBe(false);
    expect(exploreToggle().disabled).toBe(true);
    const passphrase = screen
      .getAllByTestId('publish-share-gate-passphrase')
      .find(element => element instanceof HTMLInputElement && element.type === 'password');
    fireEvent.change(passphrase!, { target: { value: 'long-enough-pass' } });

    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(apiPatch).not.toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: true });
  });

  it('drops a held choice when the page is switched to Private', () => {
    renderModal();
    fireEvent.click(exploreToggle());
    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    fireEvent.click(screen.getByTestId('publish-share-visibility-public'));
    expect(exploreToggle().checked).toBe(false);
  });

  it('seeds from a prior listed publication, and turning it off unlists the new version', async () => {
    renderModal({
      resolveExisting: () =>
        Promise.resolve({
          title: 'My artifact',
          versionsCount: 1,
          slug: 's',
          visibility: 'public',
          commentPolicy: 'none',
          listedInExplore: true,
        }),
    });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(exploreToggle());
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() => listedPatch(false));
  });

  const listedExisting =
    (extra: Record<string, unknown> = {}) =>
    () =>
      Promise.resolve({
        title: 'My artifact',
        versionsCount: 1,
        slug: 's',
        visibility: 'public' as const,
        commentPolicy: 'none' as const,
        listedInExplore: true,
        ...extra,
      });

  describe('once Explore is open to signed-out visitors', () => {
    const note = () => screen.queryByTestId('publish-share-explore-listing-audience-note');
    const EVERYONE_PATCH = { listedInExplore: true, exploreAudience: 'everyone' };
    const listingPatches = () =>
      apiPatch.mock.calls.map(([, body]) => body as Record<string, unknown>).filter(body => 'listedInExplore' in body);

    beforeEach(() => {
      exploreFlag.publicOpen = true;
    });
    afterEach(() => {
      exploreFlag.publicOpen = false;
    });

    it('lists a new page for everyone', async () => {
      renderModal();
      fireEvent.click(exploreToggle());
      fireEvent.click(screen.getByTestId('publish-share-create'));
      await waitFor(() => expect(listingPatches()).toEqual([EVERYONE_PATCH]));
      expect(toast.success).toHaveBeenCalledWith('Listed in Explore');
    });

    it('leaves an earlier listing for signed-in people only when it is published again', async () => {
      renderModal({ resolveExisting: listedExisting({ ownerId: 'me' }) });
      await waitFor(() => expect(note()).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('publish-share-create'));
      await screen.findByTestId('publish-share-url');
      expect(listingPatches()).toEqual([]);
      expect(note()).toBeInTheDocument();
    });

    it('holds "Show to everyone" until publishing, then saves it', async () => {
      renderModal({ resolveExisting: listedExisting({ ownerId: 'me' }) });
      await waitFor(() => expect(note()).toBeInTheDocument());
      fireEvent.click(screen.getByTestId('publish-share-explore-listing-show-to-everyone-btn'));
      expect(note()).toBeNull();
      expect(apiPatch).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('publish-share-create'));
      await waitFor(() => expect(listingPatches()).toEqual([EVERYONE_PATCH]));
      expect(toast.success).toHaveBeenCalledWith('Now shown to everyone');
    });

    it('keeps an earlier audience through a passphrase picked and dropped', async () => {
      renderModal({ resolveExisting: listedExisting({ ownerId: 'me' }) });
      await waitFor(() => expect(note()).toBeInTheDocument());
      fireEvent.click(radio('passphrase')!);
      expect(note()).toBeNull();
      fireEvent.click(radio('none')!);
      expect(note()).toBeInTheDocument();
    });
  });

  it('keeps an untouched listing when an update goes Private and back to Public', async () => {
    renderModal({ resolveExisting: listedExisting({ ownerId: 'me' }) });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    fireEvent.click(screen.getByTestId('publish-share-visibility-public'));
    expect(exploreToggle().checked).toBe(true);

    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(apiPatch).not.toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: false });
    expect(apiPatch).not.toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: true });
  });

  it('keeps an untouched listing when an update picks a passphrase and then none again', async () => {
    renderModal({ resolveExisting: listedExisting({ ownerId: 'me' }) });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(radio('passphrase')!);
    expect(exploreToggle().checked).toBe(false);
    fireEvent.click(radio('none')!);
    expect(exploreToggle().checked).toBe(true);

    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(apiPatch).not.toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: false });
    expect(apiPatch).not.toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: true });
  });

  it('still unlists an update that ends Private', async () => {
    renderModal({ resolveExisting: listedExisting({ ownerId: 'me' }) });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));

    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() => listedPatch(false));
  });

  it('keeps a page published as new unlisted when the choice is made as soon as the listing shows', async () => {
    const loadExisting = listedExisting();
    const lookup = Promise.withResolvers<Awaited<ReturnType<typeof loadExisting>>>();
    renderModal({ resolveExisting: () => lookup.promise });

    // act() flushes passive effects before returning, which hides the gap this test needs: a click
    // that lands after React commits the listed switch but before its passive effects run.
    const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousActEnvironment = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    const clicked = Promise.withResolvers<void>();
    const observer = new MutationObserver(() => {
      const publishAsNew = radio('new');
      if (!publishAsNew || !exploreToggle().checked) return;
      observer.disconnect();
      publishAsNew.click();
      clicked.resolve();
    });
    try {
      observer.observe(document.body, { subtree: true, childList: true, attributes: true });
      lookup.resolve(await loadExisting());
      await clicked.promise;
      // Let every queued render and effect settle; a late one would turn the switch back on.
      await new Promise(resolve => setTimeout(resolve, 100));
    } finally {
      observer.disconnect();
      env.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    }

    expect((radio('new') as HTMLInputElement).checked).toBe(true);
    expect(exploreToggle().checked).toBe(false);
  });

  it('starts a page published as new unlisted, even when the earlier page is listed', async () => {
    renderModal({ resolveExisting: listedExisting() });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(radio('new')!);
    expect(exploreToggle().checked).toBe(false);

    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(apiPatch).not.toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: true });
  });

  it('lists a page published as new only when the owner turns it on for that page', async () => {
    renderModal({ resolveExisting: listedExisting() });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(radio('new')!);
    fireEvent.click(exploreToggle());
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await waitFor(() => listedPatch(true));
  });

  it('shows the stored listing again when the owner switches back to updating the page', async () => {
    renderModal({ resolveExisting: listedExisting() });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(radio('new')!);
    fireEvent.click(radio('update')!);
    expect(exploreToggle().checked).toBe(true);
  });

  it('lets a co-manager list a page published as new, since they will own it', async () => {
    renderModal({ resolveExisting: listedExisting({ ownerId: 'someone-else', listedInExplore: false }) });
    await waitFor(() => expect(exploreToggle().disabled).toBe(true));
    fireEvent.click(radio('new')!);
    expect(exploreToggle().disabled).toBe(false);
  });

  it('warns, and shows the switch off, when listing fails after publishing', async () => {
    apiPatch.mockImplementation((_url: string, body: Record<string, unknown>) =>
      'listedInExplore' in body ? Promise.reject(new Error('nope')) : Promise.resolve({ data: {} })
    );
    renderModal();
    fireEvent.click(exploreToggle());
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(toast.warning).toHaveBeenCalledWith(
      'Published, but showing it in Explore failed - you can turn it on below.'
    );
    expect(exploreToggle().checked).toBe(false);
  });

  it('saves at once after publishing', async () => {
    renderModal();
    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    fireEvent.click(exploreToggle());
    await waitFor(() => listedPatch(true));
    expect(toast.success).toHaveBeenCalledWith('Listed in Explore');
  });

  const reopen = (
    artifact: Record<string, unknown>,
    props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}
  ) => {
    apiGet.mockImplementation((url: string) =>
      Promise.resolve(url.endsWith('/share-token') ? { data: { shareToken: null } } : { data: { artifact } })
    );
    renderModal({
      resolvePublished: () =>
        Promise.resolve({ publicId: 'pub-1', url: '/p/u/them/s', tier: 'user', visibility: 'public' } as PublishResult),
      ...props,
    });
  };
  const openPublic = { visibility: 'public', accessGate: null, commentPolicy: 'none', discoverable: false } as const;

  it('reopening seeds the switch from the record', async () => {
    reopen({ ...openPublic, listedInExplore: true, ownerId: 'me' });
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    expect(exploreToggle().disabled).toBe(false);
  });

  it("cannot be turned on from someone else's page", async () => {
    reopen({ ...openPublic, listedInExplore: false, ownerId: 'someone-else' });
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(helper()).toBe("Only the page's owner can show it in Explore."));
    expect(exploreToggle().disabled).toBe(true);
  });

  it('keeps a listing shown on when the switch to Private fails, and off once it lands', async () => {
    reopen({ ...openPublic, listedInExplore: true, ownerId: 'me' });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));

    apiPatch.mockRejectedValueOnce(new Error('nope'));
    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    await waitFor(() => expect(radio('public')?.checked).toBe(true));
    expect(exploreToggle().checked).toBe(true);

    fireEvent.click(screen.getByTestId('publish-share-visibility-private'));
    await waitFor(() => expect(radio('private')?.checked).toBe(true));
    fireEvent.click(screen.getByTestId('publish-share-visibility-public'));
    await waitFor(() => expect(radio('public')?.checked).toBe(true));
    expect(exploreToggle().checked).toBe(false);
  });

  it("does not offer listing on someone else's page found by the update lookup", async () => {
    renderModal({
      resolveExisting: () =>
        Promise.resolve({
          title: 'Team page',
          versionsCount: 1,
          slug: 's',
          visibility: 'public',
          commentPolicy: 'none',
          ownerId: 'someone-else',
        }),
    });
    await waitFor(() => expect(helper()).toBe("Only the page's owner can show it in Explore."));
    expect(exploreToggle().disabled).toBe(true);
  });

  it('reopening a gated page shows the switch disabled', async () => {
    reopen({ ...openPublic, accessGate: { kind: 'passphrase' }, ownerId: 'me' });
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(exploreToggle().disabled).toBe(true));
  });

  // "Publish as new" can be picked while the reopen lookup is still out; it then moves the dialog to the manage view.
  const pickNewThenReopen = async (
    stored: Partial<PublishedManageState> & { visibility: PublishVisibility },
    props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}
  ) => {
    apiGet.mockImplementation((url: string) =>
      Promise.resolve(url.endsWith('/share-token') ? { data: { shareToken: null } } : { data: { artifact: stored } })
    );
    const lookup = Promise.withResolvers<PublishResult>();
    const publish = renderModal({
      resolveExisting: listedExisting({ ownerId: 'me' }),
      resolvePublished: () => lookup.promise,
      ...props,
    });
    await screen.findByTestId('publish-share-mode-new');
    fireEvent.click(radio('new')!);
    expect(radio('new')!.checked).toBe(true);
    const tier = stored.tier ?? 'user';
    const scopeId = stored.scopeId ?? 'me';
    lookup.resolve({
      publicId: 'pub-old',
      slug: 's',
      tier,
      scopeId,
      visibility: stored.visibility,
      url: `/p/${tier === 'organization' ? 'o' : 'u'}/${scopeId}/s`,
      publishedAt: '2026-01-01T00:00:00.000Z',
    });
    fireEvent.click(await screen.findByTestId('publish-share-republish'));
    return publish;
  };

  it('keeps a new page unlisted when "Publish as new" was picked before the reopen lookup landed', async () => {
    const publish = await pickNewThenReopen({ ...openPublic, listedInExplore: true, ownerId: 'me' });
    expect(exploreToggle().checked).toBe(false);

    fireEvent.click(screen.getByTestId('publish-share-create'));
    await screen.findByTestId('publish-share-url');
    expect(publish).toHaveBeenCalledWith('public', { mode: 'new', existingSlug: 's' });
    expect(apiPatch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ listedInExplore: true }));
  });

  it('does not restore the old listing onto a new page when a manage-view save fails late', async () => {
    const save = Promise.withResolvers<{ data: object }>();
    apiPatch.mockImplementation((_url: string, body: Record<string, unknown>) =>
      'listedInExplore' in body ? save.promise : Promise.resolve({ data: {} })
    );
    const publish = vi.fn().mockResolvedValue({ publicId: 'pub-new', url: '/p/u/me/new', tier: 'user' });
    reopen({ ...openPublic, listedInExplore: true, ownerId: 'me' }, { resolveExisting: listedExisting(), publish });
    await waitFor(() => expect(exploreToggle()).toBeChecked());
    fireEvent.click(exploreToggle());
    await waitFor(() => listedPatch(false));

    fireEvent.click(screen.getByTestId('publish-share-republish'));
    fireEvent.click(radio('new')!);
    expect(exploreToggle()).not.toBeChecked();

    await act(async () => save.reject(new Error('Could not save old listing')));
    expect(exploreToggle()).not.toBeChecked();
    fireEvent.click(screen.getByTestId('publish-share-create'));
    const link = (await screen.findByTestId('publish-share-url')) as HTMLInputElement;
    expect(link.value).toContain('/p/u/me/new');
    expect(publish).toHaveBeenCalledWith('public', { mode: 'new', existingSlug: 's' });
    expect(apiPatch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ listedInExplore: true }));
  });

  it('keeps an Explore change made in the manage view when publishing a new version', async () => {
    reopen({ ...openPublic, listedInExplore: true, ownerId: 'me' }, { resolveExisting: listedExisting() });
    await waitFor(() => expect(exploreToggle().checked).toBe(true));
    fireEvent.click(exploreToggle());
    await waitFor(() => listedPatch(false));

    fireEvent.click(screen.getByTestId('publish-share-republish'));
    expect(exploreToggle().checked).toBe(false);
  });

  describe('for a Team page', () => {
    beforeEach(() => {
      membership.current = { data: [ACME], isLoading: false, isError: false };
    });
    const TEAM_RESULT = {
      publicId: 'pub-1',
      url: '/p/o/org-1/s',
      tier: 'organization',
      scopeId: 'org-1',
    } as PublishResult;
    const pick = (value: string) => fireEvent.click(screen.getByTestId(`publish-share-visibility-${value}`));
    const teamPatches = () =>
      apiPatch.mock.calls.map(([, body]) => body as Record<string, unknown>).filter(body => 'listedForTeam' in body);
    const publicPatches = () =>
      apiPatch.mock.calls.map(([, body]) => body as Record<string, unknown>).filter(body => 'listedInExplore' in body);
    const create = async () => {
      fireEvent.click(screen.getByTestId('publish-share-create'));
      await screen.findByTestId('publish-share-url');
    };
    const renderTeam = (props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}) =>
      renderModal({
        publish: vi.fn().mockResolvedValue(TEAM_RESULT),
        ...props,
      });
    const teamExisting = (extra: Record<string, unknown> = {}) =>
      listedExisting({
        tier: 'organization',
        visibility: 'organization',
        listedInExplore: false,
        ownerId: 'me',
        ...extra,
      });

    beforeEach(() => {
      userState.currentUser = { id: 'me', organizationId: 'org-1' };
      useSelectedAccount.setState({ selectedAccount: { id: 'org-1', name: 'Acme', personal: false } as never });
    });
    afterEach(() => useSelectedAccount.setState({ selectedAccount: null }));

    it('is on when Team is picked, and publishing leaves the server default alone', async () => {
      renderTeam();
      pick('organization');
      expect(exploreToggle().checked).toBe(true);
      expect(helper()).toBe('Members of Acme can find this page in Explore, shown with your name and avatar.');
      await create();
      expect(exploreToggle().checked).toBe(true);
      expect(teamPatches()).toEqual([]);
      expect(publicPatches()).toEqual([]);
    });

    it('turned off before publishing, takes the page out of the team list', async () => {
      renderTeam();
      pick('organization');
      fireEvent.click(exploreToggle());
      expect(teamPatches()).toEqual([]);
      await create();
      expect(teamPatches()).toEqual([{ listedForTeam: false }]);
      expect(exploreToggle().checked).toBe(false);
    });

    it('says so when taking it out of the team list fails', async () => {
      apiPatch.mockImplementation((_url: string, body: Record<string, unknown>) =>
        'listedForTeam' in body ? Promise.reject(new Error('nope')) : Promise.resolve({ data: {} })
      );
      renderTeam();
      pick('organization');
      fireEvent.click(exploreToggle());
      await create();
      expect(toast.warning).toHaveBeenCalledWith(
        'Published, but removing it from Explore failed - you can turn it off below.'
      );
      expect(exploreToggle().checked).toBe(true);
    });

    it('keeps the team and public choices apart', async () => {
      renderTeam();
      fireEvent.click(exploreToggle());
      pick('organization');
      pick('public');
      expect(exploreToggle().checked).toBe(false);
      await create();
      expect(publicPatches()).toEqual([]);
    });

    it('updating a Team page shows and keeps its stored choice', async () => {
      renderTeam({ resolveExisting: teamExisting({ listedForTeam: false }) });
      await waitFor(() => expect(radio('organization')?.checked).toBe(true));
      expect(exploreToggle().checked).toBe(false);
      expect(exploreToggle().disabled).toBe(false);
      await create();
      expect(teamPatches()).toEqual([]);
      expect(exploreToggle().checked).toBe(false);
    });

    it('lists a page kept out of the team list once its owner turns it on while updating', async () => {
      renderTeam({ resolveExisting: teamExisting({ listedForTeam: false }) });
      await waitFor(() => expect(radio('organization')?.checked).toBe(true));
      fireEvent.click(exploreToggle());
      await create();
      expect(teamPatches()).toEqual([{ listedForTeam: true }]);
      expect(toast.success).toHaveBeenCalledWith('Shown to your team in Explore');
    });

    it("someone else's page cannot be turned on", async () => {
      renderTeam({ resolveExisting: teamExisting({ listedForTeam: false, ownerId: 'someone-else' }) });
      await waitFor(() => expect(helper()).toBe("Only the page's owner can show it in Explore."));
      expect(exploreToggle().disabled).toBe(true);
    });

    it('starts on again when publishing as a new page', async () => {
      renderTeam({ resolveExisting: teamExisting({ listedForTeam: false }) });
      await waitFor(() => expect(radio('organization')?.checked).toBe(true));
      fireEvent.click(radio('new')!);
      expect(exploreToggle().checked).toBe(true);
    });

    it('follows the page between Team and Private once published', async () => {
      renderTeam();
      pick('organization');
      fireEvent.click(exploreToggle());
      await create();
      pick('private');
      await waitFor(() => expect(helper()).toContain('Share the page with your team'));
      expect(exploreToggle().checked).toBe(false);
      pick('organization');
      await waitFor(() => expect(exploreToggle().checked).toBe(true));
      fireEvent.click(exploreToggle());
      await waitFor(() => expect(teamPatches()).toEqual([{ listedForTeam: false }, { listedForTeam: false }]));
    });

    it('keeps the stored choice when the move away from Team fails', async () => {
      renderTeam();
      pick('organization');
      fireEvent.click(exploreToggle());
      await create();
      apiPatch.mockRejectedValueOnce(new Error('nope'));
      pick('private');
      await waitFor(() => expect(radio('organization')?.checked).toBe(true));
      expect(exploreToggle().checked).toBe(false);
    });

    it('names Team as a way in for a private page', () => {
      renderTeam({ defaultVisibility: 'private' });
      expect(helper()).toBe(
        'Share the page with your team, or make it public with no passphrase, to show it in Explore.'
      );
    });

    it('reopening seeds the switch from the record', async () => {
      apiGet.mockImplementation((url: string) =>
        Promise.resolve(
          url.endsWith('/share-token')
            ? { data: { shareToken: null } }
            : {
                data: {
                  artifact: {
                    tier: 'organization',
                    scopeId: 'org-1',
                    visibility: 'organization',
                    listedForTeam: false,
                    ownerId: 'me',
                  },
                },
              }
        )
      );
      renderTeam({
        resolvePublished: () => Promise.resolve({ ...TEAM_RESULT, visibility: 'organization' } as PublishResult),
      });
      await screen.findByTestId('publish-share-url');
      await waitFor(() => expect(helper()).toContain('Members of Acme'));
      expect(exploreToggle().checked).toBe(false);
      expect(exploreToggle().disabled).toBe(false);
    });

    it('gives a new Team page the default listing when "Publish as new" was picked before the reopen lookup', async () => {
      await pickNewThenReopen(
        { tier: 'organization', scopeId: 'org-1', visibility: 'organization', listedForTeam: false, ownerId: 'me' },
        {
          resolveExisting: teamExisting({ listedForTeam: false }),
          publish: vi.fn().mockResolvedValue(TEAM_RESULT),
        }
      );
      expect(exploreToggle().checked).toBe(true);

      await create();
      expect(teamPatches()).toEqual([]);
    });
  });
});

describe('PublishShareModal - publish as an organization', () => {
  const RESULT = { publicId: 'post-1', url: '/p/o/org-1/hello', visibility: 'public' } as PublishResult;
  const publish = vi.fn();
  const onClose = vi.fn();
  type ModalProps = React.ComponentProps<typeof PublishShareModal>;
  const dialog = (props: Partial<ModalProps> = {}) => (
    <Wrapper>
      <PublishShareModal open onClose={onClose} publish={publish} title="Hello" {...props} />
    </Wrapper>
  );
  const pickOrg = () => fireEvent.click(screen.getByTestId('publish-share-as-organization'));
  const create = () => fireEvent.click(screen.getByTestId('publish-share-create'));
  const httpError = (status: number, data: unknown) =>
    new AxiosError('failed', undefined, undefined, undefined, {
      status,
      data,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
    });

  beforeEach(() => {
    publisherOrg.current = { id: 'org-1', name: 'Acme' };
    publish.mockReset().mockResolvedValue(RESULT);
    onClose.mockReset();
    apiPatch.mockClear();
    apiDelete.mockClear();
  });
  afterEach(() => {
    publisherOrg.current = null;
  });

  it('offers no choice to someone who may not publish as an organization', () => {
    publisherOrg.current = null;
    render(dialog());
    expect(screen.queryByTestId('publish-share-as')).not.toBeInTheDocument();
  });

  it('starts on You every time the dialog opens', () => {
    const { rerender } = render(dialog());
    pickOrg();
    expect(screen.getByTestId('publish-share-as-organization')).toBeChecked();
    rerender(dialog({ open: false }));
    rerender(dialog());
    expect(screen.getByTestId('publish-share-as-user')).toBeChecked();
  });

  it('is not offered when updating an existing page', async () => {
    render(
      dialog({
        resolveExisting: () => Promise.resolve({ title: 'Hello', versionsCount: 1, slug: 's', visibility: 'private' }),
      })
    );
    await screen.findByTestId('publish-share-mode-update');
    expect(screen.queryByTestId('publish-share-as')).not.toBeInTheDocument();
    fireEvent.click(radio('new')!);
    expect(screen.getByTestId('publish-share-as')).toBeInTheDocument();
  });

  it('hides visibility, access and Explore, and lists the post in search by default', async () => {
    render(dialog());
    pickOrg();
    expect(screen.queryByTestId('publish-share-visibility')).not.toBeInTheDocument();
    expect(screen.queryByTestId('publish-share-gate')).not.toBeInTheDocument();
    expect(screen.queryByTestId('publish-share-explore-listing-toggle')).not.toBeInTheDocument();
    expect(screen.getByTestId('publish-share-as-note')).toHaveTextContent("Public, under Acme's name.");
    expect(screen.getByTestId('publish-share-create')).toHaveTextContent('Publish as Acme');
    create();
    await waitFor(() =>
      expect(publish).toHaveBeenCalledExactlyOnceWith('public', { mode: 'new', officialOrgId: 'org-1' })
    );
    expect(await screen.findByText('Published as Acme')).toBeInTheDocument();
    expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { discoverable: true });
    expect(screen.queryByTestId('publish-share-visibility')).not.toBeInTheDocument();
    expect(screen.queryByTestId('publish-share-as')).not.toBeInTheDocument();
  });

  it('keeps a personal page out of search after the organization was picked and dropped', async () => {
    render(dialog());
    pickOrg();
    fireEvent.click(screen.getByTestId('publish-share-as-user'));
    create();
    await waitFor(() => expect(publish).toHaveBeenCalledOnce());
    expect(publish.mock.calls[0][1]).not.toHaveProperty('officialOrgId');
    await screen.findByText('Shared & ready');
    expect(apiPatch).not.toHaveBeenCalledWith(expect.anything(), { discoverable: true });
  });

  it('never sends a passphrase staged before the organization was picked', async () => {
    render(dialog());
    fireEvent.click(screen.getByTestId('publish-share-gate-passphrase'));
    pickOrg();
    create();
    await screen.findByText('Published as Acme');
    expect(JSON.stringify(apiPatch.mock.calls)).not.toContain('accessGate');
  });

  it.each([
    [403, { errorCode: 'not_org_publisher' }, 'You can no longer publish as Acme. Ask the team owner.'],
    [422, { error: 'That page has a script we do not allow.' }, 'That page has a script we do not allow.'],
    [500, { error: 'boom' }, "Couldn't publish as Acme. Try again."],
  ])('explains a %i and stays on the form', async (status, data, message) => {
    publish.mockRejectedValue(httpError(status, data));
    render(dialog());
    pickOrg();
    create();
    expect(await screen.findByTestId('publish-share-as-error')).toHaveTextContent(message);
    expect(screen.getByTestId('publish-share-create')).toBeEnabled();
  });

  describe('when a setting fails to save on a post that already has its own', () => {
    const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
    const listingSwitch = () => screen.queryByTestId('publish-share-discoverable-toggle') as HTMLInputElement | null;
    const failSetting = (key: 'discoverable' | 'commentPolicy') =>
      apiPatch.mockImplementation((_url: string, body: Record<string, unknown>) =>
        key in body ? Promise.reject(new Error('nope')) : Promise.resolve({ data: {} })
      );
    const storedAs = (artifact: Record<string, unknown>) =>
      apiGet.mockImplementation((url: string) =>
        url.endsWith('/artifacts/post-1') ? Promise.resolve({ data: { artifact } }) : Promise.reject(new Error('404'))
      );
    const publishUnlisted = async () => {
      render(dialog());
      pickOrg();
      fireEvent.click(listingSwitch()!);
      expect(listingSwitch()).not.toBeChecked();
      create();
      await screen.findByText('Published as Acme');
      expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { discoverable: false });
    };

    beforeEach(() => vi.mocked(toast.warning).mockClear());
    afterEach(() => {
      apiPatch.mockReset().mockResolvedValue({ data: {} });
      apiGet.mockReset();
    });

    it('shows the post as still listed', async () => {
      failSetting('discoverable');
      storedAs({ visibility: 'public', discoverable: true, commentPolicy: 'open' });
      await publishUnlisted();
      expect(listingSwitch()).toBeChecked();
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('search-listing setting failed'));
    });

    it('does not warn when the save landed and only its response was lost', async () => {
      failSetting('discoverable');
      storedAs({ visibility: 'public', discoverable: false, commentPolicy: 'open' });
      await publishUnlisted();
      expect(listingSwitch()).not.toBeChecked();
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('shows unknown when the stored value cannot be read, until a check succeeds', async () => {
      failSetting('discoverable');
      apiGet.mockRejectedValue(new Error('offline'));
      await publishUnlisted();
      expect(listingSwitch()).toBeNull();
      expect(screen.getByTestId('publish-share-listing-unknown')).toBeInTheDocument();
      expect(screen.queryByTestId('publish-share-comments-unknown')).toBeNull();

      storedAs({ visibility: 'public', discoverable: true, commentPolicy: 'open' });
      fireEvent.click(screen.getByTestId('publish-share-listing-recheck'));
      await waitFor(() => expect(listingSwitch()).toBeChecked());
      expect(screen.queryByTestId('publish-share-listing-unknown')).toBeNull();
    });

    it('shows comments as stored', async () => {
      failSetting('commentPolicy');
      storedAs({ visibility: 'public', discoverable: false, commentPolicy: 'none' });
      await publishUnlisted();
      expect(screen.getByTestId('publish-share-comments-toggle')).not.toBeChecked();
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('comments setting failed'));
    });
  });

  it('turns comments off on a post that may already have them on', async () => {
    render(dialog());
    pickOrg();
    fireEvent.click(screen.getByTestId('publish-share-comments-toggle'));
    create();
    await screen.findByText('Published as Acme');
    expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { commentPolicy: 'none' });
  });

  describe('when the organization already published this', () => {
    type Stored = { commentPolicy: 'none' | 'open' | 'restricted'; discoverable: boolean };
    const comments = () => screen.getByTestId('publish-share-comments-toggle');
    const listing = () => screen.getByTestId('publish-share-discoverable-toggle');
    const existingPost = (stored: Stored | null) => vi.fn(() => Promise.resolve(stored));

    it('starts from the settings of that post and saves them back', async () => {
      const resolveOfficialPost = existingPost({ commentPolicy: 'restricted', discoverable: false });
      render(dialog({ resolveOfficialPost }));
      pickOrg();
      await waitFor(() => expect(screen.getByTestId('publish-share-create')).toBeEnabled());
      expect(resolveOfficialPost).toHaveBeenCalledExactlyOnceWith('org-1');
      expect(comments()).toBeChecked();
      expect(listing()).not.toBeChecked();
      create();
      await screen.findByText('Published as Acme');
      expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { commentPolicy: 'restricted' });
      expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { discoverable: false });
      expect(listing()).not.toBeChecked();
    });

    it('keeps comments off when that post has them off, without touching the personal choice', async () => {
      render(dialog({ resolveOfficialPost: existingPost({ commentPolicy: 'none', discoverable: true }) }));
      pickOrg();
      await waitFor(() => expect(comments()).not.toBeChecked());
      expect(listing()).toBeChecked();
      fireEvent.click(screen.getByTestId('publish-share-as-user'));
      expect(comments()).toBeChecked();
      expect(listing()).not.toBeChecked();
      pickOrg();
      create();
      await screen.findByText('Published as Acme');
      expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { commentPolicy: 'none' });
      expect(comments()).not.toBeChecked();
    });

    it('holds publishing as the organization, and only that, until the answer is in', async () => {
      let answer: (stored: Stored | null) => void = () => undefined;
      render(dialog({ resolveOfficialPost: () => new Promise(resolve => (answer = resolve)) }));
      expect(screen.getByTestId('publish-share-create')).toBeEnabled();
      pickOrg();
      expect(screen.getByTestId('publish-share-create')).toBeDisabled();
      expect(comments()).toBeDisabled();
      expect(listing()).toBeDisabled();
      await act(async () => answer(null));
      expect(screen.getByTestId('publish-share-create')).toBeEnabled();
      expect(comments()).toBeChecked();
      expect(listing()).toBeChecked();
    });

    it('does not publish over settings it could not read, and can try again', async () => {
      const resolveOfficialPost = vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({ commentPolicy: 'open', discoverable: false });
      render(dialog({ resolveOfficialPost }));
      pickOrg();
      expect(await screen.findByTestId('publish-share-official-lookup-error')).toHaveTextContent(
        "Couldn't check whether Acme already published this."
      );
      expect(screen.getByTestId('publish-share-create')).toBeDisabled();
      fireEvent.click(screen.getByTestId('publish-share-official-lookup-retry'));
      await waitFor(() => expect(screen.getByTestId('publish-share-create')).toBeEnabled());
      expect(screen.queryByTestId('publish-share-official-lookup-error')).not.toBeInTheDocument();
      expect(listing()).not.toBeChecked();
    });
  });

  describe('making a personal page official', () => {
    const ORG_PAGE = {
      publicId: 'page-1',
      url: '/p/u/me/hello',
      tier: 'user',
      scopeId: 'me',
      slug: 'hello',
      visibility: 'private',
    } as PublishResult;
    const POST = { ...ORG_PAGE, url: '/p/o/org-1/hello', tier: 'organization', scopeId: 'org-1', visibility: 'public' };
    const shared = async (page: Partial<PublishResult> = {}, props: Partial<ModalProps> = {}) => {
      publish.mockResolvedValue({ ...ORG_PAGE, ...page });
      render(dialog(props));
      create();
      await screen.findByText('Shared & ready');
    };
    const openDialog = () => fireEvent.click(screen.getByTestId('make-official-open-btn'));
    const confirm = () => fireEvent.click(screen.getByTestId('make-official-confirm-btn'));
    beforeEach(() => apiPost.mockReset().mockResolvedValue({ data: POST }));

    it('is offered only to a publisher, and for a Team page only in its own team', async () => {
      await shared({ tier: 'organization', scopeId: 'org-2' });
      expect(screen.queryByTestId('make-official-row')).not.toBeInTheDocument();
      cleanup();
      publisherOrg.current = null;
      await shared();
      expect(screen.queryByTestId('make-official-row')).not.toBeInTheDocument();
      cleanup();
      publisherOrg.current = { id: 'org-1', name: 'Acme' };
      await shared({ tier: 'organization', scopeId: 'org-1' });
      expect(screen.getByTestId('make-official-row')).toBeInTheDocument();
    });

    it('says what changes before converting, then shows the post at its new link', async () => {
      await shared();
      openDialog();
      const effects = screen.getByTestId('make-official-effects');
      expect(effects).toHaveTextContent('It becomes public.');
      expect(effects).toHaveTextContent('The old link redirects to the new one.');
      expect(screen.getByTestId('make-official-dialog')).toHaveTextContent("You can't undo this.");
      expect(apiPost).not.toHaveBeenCalled();
      fireEvent.change(screen.getByTestId('make-official-address'), { target: { value: 'launch' } });
      confirm();
      await screen.findByText('Published as Acme');
      expect(apiPost).toHaveBeenCalledExactlyOnceWith('/api/publish/page-1/make-official', {
        organizationId: 'org-1',
        slug: 'launch',
      });
      expect(screen.queryByTestId('make-official-dialog')).not.toBeInTheDocument();
      expect(screen.queryByTestId('make-official-row')).not.toBeInTheDocument();
      expect(screen.getByText('Published as Acme')).toHaveFocus();
      expect(screen.queryByTestId('publish-share-visibility')).not.toBeInTheDocument();
    });

    it.each([
      ['passphrase', 'Its passphrase is removed.'],
      ['domain', 'Its domain limit is removed.'],
      [undefined, 'Any passphrase or domain limit is removed.'],
    ] as const)('says what happens to a %s limit', (gate, sentence) => {
      render(
        <Wrapper>
          <MakeOfficialPost
            page={ORG_PAGE}
            organization={{ id: 'org-1', name: 'Acme' }}
            gate={gate}
            disabled={false}
            onConverted={vi.fn()}
          />
        </Wrapper>
      );
      openDialog();
      expect(screen.getByTestId('make-official-effects')).toHaveTextContent(sentence);
    });

    it("titles a separate page published after converting as the user's own", async () => {
      render(
        dialog({
          resolveExisting: () => Promise.resolve({ title: 'Hello', versionsCount: 1, ...ORG_PAGE }),
          resolvePublished: () => Promise.resolve(ORG_PAGE),
        } as Partial<ModalProps>)
      );
      await screen.findByTestId('make-official-row');
      openDialog();
      confirm();
      await screen.findByText('Published as Acme');
      publish.mockResolvedValue({ ...ORG_PAGE, publicId: 'page-2', slug: 'hello-2', url: '/p/u/me/hello-2' });
      fireEvent.click(screen.getByTestId('publish-share-republish'));
      fireEvent.click(radio('new')!);
      create();
      await screen.findByText('Shared & ready');
      expect(screen.queryByText('Published as Acme')).not.toBeInTheDocument();
    });

    it('changes nothing when cancelled', async () => {
      await shared();
      openDialog();
      fireEvent.click(screen.getByTestId('make-official-cancel-btn'));
      expect(screen.queryByTestId('make-official-dialog')).not.toBeInTheDocument();
      expect(apiPost).not.toHaveBeenCalled();
      expect(screen.getByTestId('make-official-row')).toBeInTheDocument();
    });

    it('asks for another address when the organization uses this one', async () => {
      await shared();
      openDialog();
      apiPost.mockRejectedValueOnce(httpError(409, { error: 'taken', code: 'official_address_taken' }));
      confirm();
      expect(await screen.findByTestId('make-official-address-error')).toHaveTextContent('Acme already has a post');
      expect(screen.getByTestId('make-official-confirm-btn')).toBeDisabled();
      fireEvent.change(screen.getByTestId('make-official-address'), { target: { value: 'hello-2' } });
      expect(screen.queryByTestId('make-official-address-error')).not.toBeInTheDocument();
      expect(screen.getByTestId('make-official-confirm-btn')).toBeEnabled();
      fireEvent.change(screen.getByTestId('make-official-address'), { target: { value: 'Not Valid' } });
      expect(screen.getByTestId('make-official-confirm-btn')).toBeDisabled();
    });

    it.each([
      [500, { error: 'boom' }, "Couldn't make this official. Your page hasn't changed."],
      [403, { errorCode: 'not_org_publisher' }, 'You can no longer publish as Acme. Ask the team owner.'],
      [409, { error: 'The page changed.' }, 'The page changed.'],
    ])('explains a %i and lets the user try again', async (status, data, message) => {
      await shared();
      openDialog();
      apiPost.mockRejectedValueOnce(httpError(status, data));
      confirm();
      expect(await screen.findByTestId('make-official-error')).toHaveTextContent(message);
      expect(screen.getByTestId('make-official-confirm-btn')).toBeEnabled();
    });

    it('does not claim the page is unchanged when no answer came back', async () => {
      await shared();
      openDialog();
      apiPost.mockRejectedValueOnce(new AxiosError('Network Error'));
      confirm();
      expect(await screen.findByTestId('make-official-error')).toHaveTextContent("Couldn't confirm the change.");
    });

    it('keeps the link of a shared reply, so it asks for no address', async () => {
      await shared({ url: '/p/r/page-1', slug: 'r-page-1' });
      openDialog();
      expect(screen.queryByTestId('make-official-address')).not.toBeInTheDocument();
      expect(screen.getByTestId('make-official-effects')).not.toHaveTextContent('Its link changes');
      confirm();
      await screen.findByText('Published as Acme');
      expect(apiPost).toHaveBeenCalledWith('/api/publish/page-1/make-official', { organizationId: 'org-1' });
    });

    it('reopens a converted page as an update of the post, never as a second one', async () => {
      render(
        dialog({
          resolveExisting: () =>
            Promise.resolve({
              title: 'Hello',
              versionsCount: 1,
              slug: 'launch',
              visibility: 'public',
              commentPolicy: 'none',
              discoverable: false,
              publishedAs: 'organization',
              scopeId: 'org-1',
            }),
        })
      );
      await screen.findByTestId('publish-share-mode-update');
      expect(screen.queryByTestId('publish-share-visibility')).not.toBeInTheDocument();
      create();
      await screen.findByText('Published as Acme');
      expect(publish).toHaveBeenCalledExactlyOnceWith('public', {
        mode: 'update',
        existingSlug: 'launch',
        officialOrgId: 'org-1',
      });
      expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { commentPolicy: 'none' });
      cleanup();
      render(
        dialog({
          resolveExisting: () =>
            Promise.resolve({
              title: 'Hello',
              versionsCount: 1,
              slug: 'launch',
              visibility: 'public',
              publishedAs: 'organization',
              scopeId: 'org-1',
            }),
        })
      );
      await screen.findByTestId('publish-share-mode-update');
      fireEvent.click(radio('new')!);
      expect(screen.queryByTestId('publish-share-as')).not.toBeInTheDocument();
      publish.mockResolvedValue(ORG_PAGE);
      create();
      await screen.findByText('Shared & ready');
      expect(screen.getByTestId('publish-share-visibility')).toBeInTheDocument();
    });

    it('keeps settings changed on the reopened post when a new version is published', async () => {
      const found = { ...POST, commentPolicy: 'open', discoverable: true, publishedAs: 'organization' };
      const apiGet = vi.mocked(api.get);
      apiGet.mockImplementation((url: string) =>
        url.endsWith('/artifacts/page-1')
          ? Promise.resolve({ data: { artifact: found } })
          : Promise.reject(new Error('404'))
      );
      render(
        dialog({
          resolveExisting: () => Promise.resolve({ title: 'Hello', versionsCount: 1, ...found }),
          resolvePublished: () => Promise.resolve(found as PublishResult),
        } as Partial<ModalProps>)
      );
      await screen.findByText('Published as Acme');
      for (const setting of ['comments', 'discoverable']) {
        const toggle = () => screen.getByTestId(`publish-share-${setting}-toggle`);
        await waitFor(() => expect(toggle()).toBeEnabled());
        expect(toggle()).toBeChecked();
        fireEvent.click(toggle());
        await waitFor(() => expect(toggle()).not.toBeChecked());
        await waitFor(() => expect(toggle()).toBeEnabled());
      }
      apiPatch.mockClear();
      fireEvent.click(screen.getByTestId('publish-share-republish'));
      create();
      await screen.findByText('Published as Acme');
      await waitFor(() => expect(apiPatch).toHaveBeenCalledWith(expect.anything(), { commentPolicy: 'none' }));
      expect(apiPatch).toHaveBeenCalledWith(expect.anything(), { discoverable: false });
      apiGet.mockReset();
    });

    it('says the link changes on a Team page only once it gets another address', async () => {
      await shared({ tier: 'organization', scopeId: 'org-1', url: '/p/o/org-1/hello' });
      openDialog();
      expect(screen.getByTestId('make-official-effects')).not.toHaveTextContent('Its link changes');
      fireEvent.change(screen.getByTestId('make-official-address'), { target: { value: 'launch' } });
      expect(screen.getByTestId('make-official-effects')).toHaveTextContent('Its link changes');
    });
  });

  it('leaves a reopened dialog alone when an earlier publish finishes, and still saves its settings', async () => {
    let finish: (result: PublishResult) => void = () => undefined;
    publish.mockReturnValueOnce(new Promise<PublishResult>(resolve => (finish = resolve)));
    const { rerender } = render(dialog());
    pickOrg();
    create();
    rerender(dialog({ open: false }));
    rerender(dialog());
    await act(async () => finish(RESULT));
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith(expect.stringContaining('post-1'), { discoverable: true })
    );
    await act(async () => undefined);
    expect(screen.queryByText('Published as Acme')).not.toBeInTheDocument();
    expect(screen.getByTestId('publish-share-as-user')).toBeChecked();
    expect(screen.getByTestId('publish-share-create')).toBeEnabled();
  });

  it('links a published post to the organization feed, when it has an address', async () => {
    publisherOrg.current = { id: 'org-1', name: 'Acme', slug: 'acme' };
    render(dialog());
    pickOrg();
    expect(screen.getByTestId('publish-share-as-note')).toHaveTextContent('it appears on the Acme feed. You are');
    create();
    expect(await screen.findByTestId('publish-share-official-view-feed')).toHaveAttribute('href', '/o/acme');
    expect(screen.getByTestId('publish-share-intro')).toHaveTextContent('This post is live on the Acme feed.');
  });

  it('offers no feed link for an organization without an address', async () => {
    render(dialog());
    pickOrg();
    create();
    await screen.findByTestId('publish-share-official-unpublish');
    expect(screen.queryByTestId('publish-share-official-view-feed')).not.toBeInTheDocument();
  });

  it('does not close a reopened dialog when an earlier unpublish finishes', async () => {
    let finish: (value: unknown) => void = () => undefined;
    apiDelete.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    const { rerender } = render(dialog());
    pickOrg();
    create();
    fireEvent.click(await screen.findByTestId('publish-share-official-unpublish'));
    rerender(dialog({ open: false }));
    rerender(dialog());
    await act(async () => finish({ data: {} }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('drops an error when switching between updating and publishing as new', async () => {
    publish.mockRejectedValueOnce(httpError(500, { error: 'boom' }));
    render(
      dialog({
        resolveExisting: () => Promise.resolve({ title: 'Hello', versionsCount: 1, slug: 's', visibility: 'private' }),
      })
    );
    await screen.findByTestId('publish-share-mode-update');
    create();
    expect(await screen.findByTestId('publish-sharing-policy-error')).toBeInTheDocument();
    fireEvent.click(radio('new')!);
    expect(screen.queryByTestId('publish-sharing-policy-error')).not.toBeInTheDocument();
  });

  it('unpublishes the post and closes', async () => {
    render(dialog());
    pickOrg();
    create();
    fireEvent.click(await screen.findByTestId('publish-share-official-unpublish'));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(apiDelete).toHaveBeenCalledWith(expect.stringContaining('post-1'));
  });
});

describe('PublishShareModal - choosing the team to publish to', () => {
  const apiGet = api.get as unknown as ReturnType<typeof vi.fn>;
  const TEAM_PAGE = {
    publicId: 'team-1',
    url: '/p/o/org-2/s',
    tier: 'organization',
    scopeId: 'org-2',
    slug: 's',
    visibility: 'organization',
    publishedAt: '2026-01-01T00:00:00.000Z',
  } as PublishResult;
  /** Policy answers by organization id, or by `content` for the item itself. */
  let policies: Record<string, unknown> = {};
  const publish = vi.fn();

  const dialog = (props: Partial<React.ComponentProps<typeof PublishShareModal>> = {}) => (
    <Wrapper>
      <PublishShareModal
        open
        onClose={() => {}}
        publish={publish}
        title="Report"
        defaultVisibility="private"
        {...props}
      />
    </Wrapper>
  );
  const show = (props?: Parameters<typeof dialog>[0]) => render(dialog(props));
  const row = () => screen.getByTestId('publish-share-visibility-organization');
  const hint = () => screen.getByTestId('publish-share-visibility-organization-hint').textContent;
  const picker = () => screen.queryByTestId('publish-share-team-org');
  const pickerButton = () => within(picker()!).getByRole('combobox');
  const pickTeam = () => fireEvent.click(radio('organization')!);
  const choose = async (name: string) => {
    fireEvent.mouseDown(pickerButton());
    fireEvent.click(pickerButton());
    fireEvent.click(await screen.findByRole('option', { name }));
  };
  const createButton = () => screen.getByTestId('publish-share-create');
  const selectAccount = (id: string, personal = false) =>
    useSelectedAccount.setState({ selectedAccount: { id, name: id, personal, credits: 0 } });
  const reach = (name: string) => `Members of ${name}, and anyone you send a private link to`;

  beforeEach(() => {
    userState.currentUser = { id: 'me' };
    membership.current = { data: [ZEBRA, ACME], isLoading: false, isError: false };
    membership.refetch.mockReset();
    useLastTeamPublish.setState({ organizationByUser: {} });
    selectAccount('me', true);
    policies = {};
    publish.mockReset().mockResolvedValue(TEAM_PAGE);
    apiPatch.mockReset().mockResolvedValue({ data: {} });
    vi.mocked(toast.error).mockClear();
    apiGet.mockReset().mockImplementation((url: string, config?: { params?: { organizationId?: string } }) => {
      if (url === '/api/publish/policy') {
        return Promise.resolve({
          data: policies[config?.params?.organizationId ?? 'content'] ?? { publicLinkBlockedReason: null },
        });
      }
      return Promise.resolve({ data: url.endsWith('/share-token') ? { shareToken: null } : { artifact: {} } });
    });
  });
  afterEach(() => useSelectedAccount.setState({ selectedAccount: null }));

  it('names the only organization, with Personal selected and nothing to pick', async () => {
    membership.current.data = [ACME];
    show();
    expect(hint()).toBe(reach('Acme'));
    pickTeam();
    expect(picker()).toBeNull();
    fireEvent.click(createButton());
    await waitFor(() =>
      expect(publish).toHaveBeenCalledWith('organization', expect.objectContaining({ organizationId: 'org-1' }))
    );
    expect(useSelectedAccount.getState().selectedAccount?.id).toBe('me');
    expect(useLastTeamPublish.getState().organizationByUser).toEqual({});
  });

  it('asks a member of several, and publishes only once they pick', async () => {
    show();
    expect(picker()).toBeNull();
    expect(hint()).toBe(reach('the organization you choose'));
    pickTeam();
    expect(pickerButton()).toHaveTextContent('Choose an organization');
    expect(createButton()).toBeDisabled();

    await choose('Zebra');
    expect(hint()).toBe(reach('Zebra'));
    expect(useLastTeamPublish.getState().organizationByUser).toEqual({});
    fireEvent.click(createButton());
    await screen.findByTestId('publish-share-url');
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      'organization',
      expect.objectContaining({ mode: 'new', organizationId: 'org-2' })
    );
    expect(useLastTeamPublish.getState().organizationByUser).toEqual({ me: 'org-2' });
    expect(useSelectedAccount.getState().selectedAccount).toMatchObject({ id: 'me', personal: true });
    expect(hint()).toContain('Members of Zebra');
    expect(picker()).toBeNull();
  });

  it('lists organizations by name, after the Team radio', async () => {
    show();
    pickTeam();
    fireEvent.mouseDown(pickerButton());
    fireEvent.click(pickerButton());
    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['Acme', 'Zebra']);
    expect(row().contains(pickerButton())).toBe(true);
    expect(radio('organization')!.compareDocumentPosition(pickerButton())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('prefills the selected organization and lets the user pick another without selecting it', async () => {
    selectAccount('org-1');
    show();
    expect(hint()).toBe(reach('Acme'));
    pickTeam();
    expect(pickerButton()).toHaveTextContent('Acme');
    await choose('Zebra');
    expect(hint()).toBe(reach('Zebra'));
    expect(useSelectedAccount.getState().selectedAccount?.id).toBe('org-1');
  });

  it('prefills the last organization published to, unless the user has left it', () => {
    useLastTeamPublish.setState({ organizationByUser: { me: 'org-2', other: 'org-1' } });
    const { unmount } = show();
    pickTeam();
    expect(pickerButton()).toHaveTextContent('Zebra');
    unmount();
    useLastTeamPublish.setState({ organizationByUser: { me: 'org-left' } });
    show();
    pickTeam();
    expect(pickerButton()).toHaveTextContent('Choose an organization');
  });

  it('forgets an unpublished pick when the dialog is opened again', async () => {
    const view = show();
    pickTeam();
    await choose('Zebra');
    view.rerender(dialog({ open: false }));
    view.rerender(dialog());
    pickTeam();
    expect(pickerButton()).toHaveTextContent('Choose an organization');
  });

  it('does not select the row when only its picker is clicked', () => {
    membership.current = { data: undefined, isLoading: true, isError: false };
    show();
    fireEvent.click(picker()!);
    expect(radio('organization')).not.toBeChecked();
  });

  it('shows a disabled picker while organizations load', () => {
    membership.current = { data: undefined, isLoading: true, isError: false };
    show();
    expect(pickerButton()).toHaveTextContent('Loading organizations...');
    expect(pickerButton()).toBeDisabled();
    pickTeam();
    expect(createButton()).toBeDisabled();
  });

  it('holds a member of one organization back until the item lookup settles, without a picker', async () => {
    membership.current.data = [ACME];
    let settle = (_response: unknown) => {};
    apiGet.mockReturnValue(new Promise(resolve => (settle = resolve)));
    show({ policySource: { artifactId: 'a1' } });
    pickTeam();
    expect(picker()).toBeNull();
    expect(createButton()).toBeDisabled();
    settle({ data: { publicLinkBlockedReason: null, contentOrganizationId: null } });
    await waitFor(() => expect(createButton()).toBeEnabled());
    expect(hint()).toBe(reach('Acme'));
  });

  it('disables Team when organizations cannot be loaded', () => {
    membership.current = { data: undefined, isLoading: false, isError: true };
    show();
    expect(hint()).toBe('Could not load your organizations. Close this and try again.');
    expect(radio('organization')).toBeDisabled();
    fireEvent.click(row());
    expect(radio('private')).toBeChecked();
    expect(picker()).toBeNull();
  });

  it('disables Team when the item lookup fails, but not when the server has no such item', async () => {
    membership.current.data = [ACME];
    const respond = apiGet.getMockImplementation()!;
    let failure: unknown = new Error('offline');
    apiGet.mockImplementation((url: string, config?: { params?: { artifactId?: string } }) =>
      config?.params?.artifactId ? Promise.reject(failure) : respond(url, config)
    );
    const { unmount } = show({ policySource: { artifactId: 'a1' } });
    await waitFor(() => expect(hint()).toBe('Could not load your organizations. Close this and try again.'));
    expect(radio('organization')).toBeDisabled();
    unmount();

    failure = new AxiosError('missing', undefined, undefined, undefined, {
      status: 404,
      statusText: '',
      headers: {},
      config: { headers: new AxiosHeaders() },
      data: {},
    });
    show({ policySource: { artifactId: 'a1' } });
    pickTeam();
    await waitFor(() => expect(createButton()).toBeEnabled());
  });

  it('disables the picker while publishing', async () => {
    selectAccount('org-1');
    publish.mockReturnValue(new Promise(() => {}));
    show();
    pickTeam();
    fireEvent.click(createButton());
    await waitFor(() => expect(pickerButton()).toBeDisabled());
  });

  it.each(['code', 'errorCode'])('stays open for another pick when the user has left the team (%s)', async field => {
    publish.mockRejectedValue(
      new AxiosError('no', undefined, undefined, undefined, {
        status: 403,
        statusText: '',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: { error: 'server text', [field]: 'not_organization_member' },
      })
    );
    show();
    pickTeam();
    await choose('Zebra');
    fireEvent.click(createButton());
    expect(await screen.findByTestId('publish-sharing-policy-error')).toHaveTextContent(
      'You are no longer a member of Zebra. Choose another organization.'
    );
    expect(membership.refetch).toHaveBeenCalledOnce();
    expect(pickerButton()).toHaveTextContent('Choose an organization');
    expect(createButton()).toBeDisabled();
    expect(useLastTeamPublish.getState().organizationByUser).toEqual({});
  });

  it('fixes the organization an item already belongs to', async () => {
    selectAccount('org-1');
    policies.content = { publicLinkBlockedReason: null, contentOrganizationId: 'org-2' };
    show({ policySource: { artifactId: 'a1' } });
    await waitFor(() => expect(hint()).toBe(reach('Zebra')));
    pickTeam();
    expect(picker()).toBeNull();
    fireEvent.click(createButton());
    await waitFor(() =>
      expect(publish).toHaveBeenCalledWith('organization', expect.objectContaining({ organizationId: 'org-2' }))
    );
  });

  it('offers no other team for an item of an organization the user is not in', async () => {
    selectAccount('org-1');
    policies.content = { publicLinkBlockedReason: null, contentOrganizationId: 'org-left' };
    show({ policySource: { artifactId: 'a1' } });
    await waitFor(() => expect(hint()).toBe('You are not a member of the organization this belongs to.'));
    expect(radio('organization')).toBeDisabled();
    expect(picker()).toBeNull();
  });

  it('keeps an update on the page team, and brings the picker back for a new page', async () => {
    selectAccount('org-1');
    show({
      resolveExisting: () =>
        Promise.resolve({
          title: 'Report',
          slug: 's',
          visibility: 'organization' as const,
          tier: 'organization' as const,
          scopeId: 'org-2',
        }),
    });
    await screen.findByTestId('publish-share-mode-update');
    expect(hint()).toBe(reach('Zebra'));
    expect(picker()).toBeNull();
    fireEvent.click(radio('new')!);
    expect(pickerButton()).toHaveTextContent('Acme');
    fireEvent.click(radio('update')!);
    fireEvent.click(createButton());
    await waitFor(() =>
      expect(publish).toHaveBeenCalledWith(
        'organization',
        expect.objectContaining({ mode: 'update', organizationId: 'org-2' })
      )
    );
  });

  it('checks the sharing policy of the picked organization', async () => {
    policies['org-2'] = { publicLinkBlockedReason: 'Zebra blocks public links' };
    show();
    pickTeam();
    await choose('Acme');
    expect(screen.queryByTestId('publish-sharing-policy-explanation')).toBeNull();
    await choose('Zebra');
    expect(await screen.findByTestId('publish-sharing-policy-explanation')).toHaveTextContent(
      'Zebra blocks public links'
    );
    // A public page would be the user's own, which Zebra's policy does not cover.
    expect(radio('public')).toBeEnabled();
    fireEvent.click(createButton());
    await screen.findByTestId('publish-share-url');
    await waitFor(() => expect(radio('public')).toBeDisabled());
  });
});
