// @vitest-environment jsdom
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { AxiosError } from 'axios';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import SpaceJoinLanding from './SpaceJoinLanding';

const navigateMock = vi.hoisted(() => vi.fn());
const acceptMock = vi.hoisted(() => vi.fn());
const acceptOptions = vi.hoisted(() => ({
  current: undefined as { toastsError?: (e: unknown) => boolean } | undefined,
}));
const refuseMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => ({ success: vi.fn() }));

vi.mock('sonner', () => ({ toast: toastMock }));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigateMock }));
vi.mock('@client/app/hooks/data/invites', () => ({
  useAcceptDocument: (options: { toastsError?: (e: unknown) => boolean }) => {
    acceptOptions.current = options;
    return { mutateAsync: acceptMock };
  },
  useRefuseDocument: () => ({ mutateAsync: refuseMock }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const preview = {
  name: 'Guild',
  description: 'Where the guild plans',
  ownerName: 'Olive Owner',
  memberCount: 4,
  viewerIsMember: false,
};

const makeInvite = (spacePreview: unknown = preview) =>
  ({ type: 'Space', documentId: 'space-1', name: 'Guild', isLinkOnly: true, spacePreview }) as never;

const renderLanding = (invite = makeInvite(), onClose = vi.fn()) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <SpaceJoinLanding inviteId="tok" invite={invite} onClose={onClose} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return onClose;
};

const rejectWith = (message: string, status: number) =>
  acceptMock.mockRejectedValue(
    new AxiosError('fail', 'ERR', undefined, undefined, { status, data: { error: message } } as never)
  );

const SPACE_ROUTE = { to: '/spaces/$id', params: { id: 'space-1' } };

describe('SpaceJoinLanding', () => {
  beforeEach(() => {
    acceptMock.mockReset().mockResolvedValue({ type: 'Space', documentId: 'space-1' });
    navigateMock.mockReset();
    toastMock.success.mockReset();
    refuseMock.mockReset().mockResolvedValue(undefined);
  });

  it('shows the Space name, owner, member count and description in a labelled dialog', () => {
    renderLanding();

    expect(screen.getByRole('dialog')).toHaveAttribute('aria-labelledby', 'space-join-title');
    expect(screen.getByTestId('space-join-title')).toHaveTextContent('Guild');
    expect(screen.getByTestId('space-join-meta')).toHaveTextContent('Owned by Olive Owner');
    expect(screen.getByTestId('space-join-meta')).toHaveTextContent('4 members');
    expect(screen.getByTestId('space-join-description')).toHaveTextContent('Where the guild plans');
    expect(screen.getByTestId('space-join-btn')).toHaveTextContent('Join Space');
  });

  it('omits the description when the Space has none', () => {
    renderLanding(makeInvite({ ...preview, description: null, memberCount: 1 }));
    expect(screen.queryByTestId('space-join-description')).toBeNull();
    expect(screen.getByTestId('space-join-meta')).toHaveTextContent('1 member');
  });

  it('joins and navigates to the Space page', async () => {
    renderLanding();
    fireEvent.click(screen.getByTestId('space-join-btn'));

    await vi.waitFor(() => expect(acceptMock).toHaveBeenCalledWith('tok'));
    await vi.waitFor(() => expect(navigateMock).toHaveBeenCalledWith(SPACE_ROUTE));
    expect(toastMock.success).toHaveBeenCalledWith('Joined Guild');
  });

  it('cancels without joining', () => {
    const onClose = renderLanding();
    fireEvent.click(screen.getByTestId('space-join-cancel-btn'));
    expect(onClose).toHaveBeenCalled();
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it('offers Open Space up front when the viewer already belongs', () => {
    renderLanding(makeInvite({ ...preview, viewerIsMember: true }));
    expect(screen.queryByTestId('space-join-btn')).toBeNull();
    fireEvent.click(screen.getByTestId('space-join-open-btn'));
    expect(navigateMock).toHaveBeenCalledWith(SPACE_ROUTE);
  });

  it('offers Open Space when the accept reports the viewer is already a member', async () => {
    rejectWith('You are already a member of this space', 409);
    renderLanding();
    fireEvent.click(screen.getByTestId('space-join-btn'));

    fireEvent.click(await screen.findByTestId('space-join-open-btn'));
    expect(navigateMock).toHaveBeenCalledWith(SPACE_ROUTE);
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('treats an already-member outcome as a prompt to open, not an automatic navigation', async () => {
    acceptMock.mockResolvedValue({ type: 'Space', documentId: 'space-1', acceptOutcome: 'already-member' });
    renderLanding();
    fireEvent.click(screen.getByTestId('space-join-btn'));

    expect(await screen.findByTestId('space-join-open-btn')).toBeTruthy();
    expect(navigateMock).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it.each([
    ['Invite has been revoked', 422, 'This invite was revoked'],
    ['Invite has expired', 422, 'This invite has expired'],
    ['Invite has no remaining users', 422, 'This invite has been used up'],
    ['This space is full', 403, 'This space is full'],
    ['You cannot join this space', 403, "You can't join this space"],
    ['Space not found', 404, 'This space is not available'],
    [
      'This invite is limited to verified email addresses at example.com',
      403,
      "This invite isn't open to your account",
    ],
  ])('explains a refused join (%s) and does not navigate', async (message, status, title) => {
    rejectWith(message, status);
    renderLanding();
    fireEvent.click(screen.getByTestId('space-join-btn'));

    expect(await screen.findByTestId('space-join-title')).toHaveTextContent(title);
    expect(screen.getByTestId('space-join-error')).toBeTruthy();
    expect(screen.queryByTestId('space-join-btn')).toBeNull();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('shows a generic retry message for an unmapped failure, with the hook asked not to toast', async () => {
    acceptMock.mockRejectedValue(new Error('boom'));
    renderLanding();
    fireEvent.click(screen.getByTestId('space-join-btn'));

    expect(await screen.findByTestId('space-join-error')).toHaveTextContent('Something went wrong');
    expect(acceptOptions.current?.toastsError?.(new Error('boom'))).toBe(false);
  });

  it('shows Refuse for a named invite and refuses then closes', async () => {
    const onClose = renderLanding({ ...(makeInvite() as object), isLinkOnly: false } as never);
    fireEvent.click(screen.getByTestId('space-join-refuse-btn'));

    await vi.waitFor(() => expect(refuseMock).toHaveBeenCalledWith('tok'));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(acceptMock).not.toHaveBeenCalled();
  });

  it('shows no Refuse for a share link', () => {
    renderLanding();
    expect(screen.queryByTestId('space-join-refuse-btn')).toBeNull();
  });

  it('says the space is unavailable when no preview came back', () => {
    renderLanding(makeInvite(null));
    expect(screen.getByTestId('space-join-title')).toHaveTextContent('This space is not available');
    expect(screen.queryByTestId('space-join-btn')).toBeNull();
  });
});
