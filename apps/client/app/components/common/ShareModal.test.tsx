import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';
import { InviteType, IFabFileDocument, ISessionDocument, MAX_BULK_ITEMS, Permission } from '@bike4mind/common';
import {
  MAX_EMAIL_MESSAGE_LENGTH,
  MAX_EMAIL_RECIPIENTS,
  MAX_EMAIL_RECIPIENTS_ERROR,
  MAX_INVITE_MESSAGE_LENGTH,
  MAX_INVITE_RECIPIENTS,
  MAX_INVITE_RECIPIENTS_ERROR,
} from '@client/types/api';
import ShareDocumentModal from './ShareModal';

// ShareModal pulls in several data/context hooks. Stub them so the modal renders
// in isolation. useShareDocument's options are captured so a test can simulate
// react-query's real onError-then-reject sequence on shareDocument.mutateAsync.
const mocks = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  mutateAsync: vi.fn(),
  batchShare: vi.fn(),
  shareDocumentOptions: null as { onError?: (error: unknown) => void } | null,
  shareData: undefined as { link: string } | undefined,
  cancelInvite: vi.fn(),
  setMemberPermissions: vi.fn(),
  memberRolePending: false,
  revokeSharing: vi.fn(),
  revokeSharingPending: false,
  revokeSharingOptions: null as { onError?: () => void } | null,
  getSession: vi.fn(),
  confirm: vi.fn(),
  apiPost: vi.fn(),
  apiGet: vi.fn(),
  getUser: vi.fn(),
  currentUser: { id: 'u1', email: 'me@test.com', username: 'me' } as {
    id: string;
    email: string;
    username: string;
  } | null,
}));

vi.mock('./NotebookSpaceShares', async () => {
  const { Select, Option } = await import('@mui/joy');
  return {
    default: () => (
      <Select slotProps={{ button: { 'data-testid': 'space-picker-stub' } as object }}>
        <Option value="space-1">Design</Option>
      </Select>
    ),
  };
});
vi.mock('@client/app/hooks/data/invites', () => ({
  useShareDocument: (options: { onError?: (error: unknown) => void }) => {
    mocks.shareDocumentOptions = options;
    return { mutate: vi.fn(), mutateAsync: mocks.mutateAsync, data: mocks.shareData };
  },
  useCancelInvite: () => ({ mutate: mocks.cancelInvite, isPending: false }),
  useBatchShare: () => ({ mutateAsync: mocks.batchShare }),
}));
vi.mock('@client/app/hooks/data/user', () => ({
  useUserRevokeSharing: (options: { onError?: () => void }) => {
    mocks.revokeSharingOptions = options;
    return { mutate: mocks.revokeSharing, isPending: mocks.revokeSharingPending };
  },
  useSetSessionMemberPermissions: () => ({ mutate: mocks.setMemberPermissions, isPending: mocks.memberRolePending }),
  useGetUser: (id: string) => ({ data: mocks.getUser(id), isFetching: false }),
  userQueryKey: (id: string) => ['users', id],
}));
vi.mock('@client/app/hooks/useCopyToClipboard', () => ({
  useCopyToClipboard: () => ({ copied: false, handleCopyToClipboard: vi.fn() }),
}));
vi.mock('@client/app/hooks/useConfirmation', () => ({
  useConfirmation: () => mocks.confirm,
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: mocks.currentUser }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { post: mocks.apiPost, get: mocks.apiGet },
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('@client/app/utils/sessionsAPICalls', () => ({ getSessionByIdFromServer: mocks.getSession }));

const appTheme = extendTheme({ ...getThemeConfig() });
const createQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const TestWrapper = ({
  children,
  queryClient = createQueryClient(),
}: {
  children: React.ReactNode;
  queryClient?: QueryClient;
}) => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const renderModal = (files?: IFabFileDocument[], ownerId = 'u1') =>
  render(
    <TestWrapper>
      {files ? (
        <ShareDocumentModal files={files} type={InviteType.FabFile} open onClose={vi.fn()} />
      ) : (
        <ShareDocumentModal
          id="notebook-1"
          name="My Notebook"
          type={InviteType.Session}
          ownerId={ownerId}
          open
          onClose={vi.fn()}
        />
      )}
    </TestWrapper>
  );

// react-query's mutateAsync always rejects on failure even when onError is provided;
// this mirrors that so tests exercise the same sequence the real hook produces.
const rejectWith = (error: unknown) =>
  mocks.mutateAsync.mockImplementation(async () => {
    mocks.shareDocumentOptions?.onError?.(error);
    throw error;
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.setMemberPermissions.mockReset();
  mocks.revokeSharing.mockReset();
  mocks.getSession.mockReset();
  mocks.memberRolePending = false;
  mocks.revokeSharingPending = false;
  mocks.revokeSharingOptions = null;
  mocks.mutateAsync.mockResolvedValue({});
  mocks.apiGet.mockResolvedValue({ data: { policy: null } });
  mocks.getSession.mockRejectedValue(new Error('not stubbed'));
  mocks.shareData = undefined;
  mocks.currentUser = { id: 'u1', email: 'me@test.com', username: 'me' };
});

const setupUser = () => userEvent.setup({ delay: null });

const commitRecipient = (value: string) => {
  const input = screen.getByTestId('share-modal-recipients-input');
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: 'Enter' });
};

const typeRecipient = (value: string) =>
  fireEvent.change(screen.getByTestId('share-modal-recipients-input'), { target: { value } });

const openByUsersTab = async (files?: IFabFileDocument[]) => {
  renderModal(files);
  const user = setupUser();
  await user.click(screen.getByText('By Users'));
  return user;
};

describe('ShareModal - By Link tab', () => {
  it('blocks generation but keeps existing link revocation available under organization restrictions', async () => {
    mocks.apiGet.mockResolvedValue({
      data: { policy: { allowPublicLinks: false, allowExternalSharing: false, allowedDomains: ['partner.example'] } },
    });
    renderModal();
    await screen.findByTestId('share-modal-policy-explanation');
    expect(screen.getByTestId('share-modal-link-tab')).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('share-modal-submit-button')).toBeDisabled();
    await setupUser().click(screen.getByTestId('share-modal-turn-off-links-button'));
    const confirmation = mocks.confirm.mock.calls.at(-1)?.[0] as { onOk: () => void };
    confirmation.onOk();
    expect(mocks.cancelInvite).toHaveBeenCalledWith({ id: 'notebook-1', type: InviteType.Session });
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByTestId('share-modal-policy-explanation')).toHaveTextContent(
      'Your organization does not allow public links'
    );
    expect(
      screen.getByText('Only organization members and recipients at partner.example can receive this share.')
    ).toBeInTheDocument();
  });

  it('marks Description optional, enables Generate with it empty, and tells a notebook owner the link reaches its shareable attached files', () => {
    renderModal();
    // The "By Link" tab is the default (tabIndex 1), so the Description field is visible.
    expect(screen.getByTestId('share-modal-description-label')).toHaveTextContent('Description (Optional)');
    expect(screen.getByTestId('share-modal-submit-button')).not.toBeDisabled();
    expect(screen.queryByTestId('share-modal-generated-link')).not.toBeInTheDocument();
    expect(screen.getByTestId('share-modal-link-access-note')).toHaveTextContent(
      "Anyone with the link can open this notebook after signing in, along with the attached files you're allowed to share. Links keep working until you turn them off."
    );
  });

  it('keeps the file note free of the notebook-only attached-files wording', () => {
    render(
      <TestWrapper>
        <ShareDocumentModal id="file-1" name="a.pdf" type={InviteType.FabFile} ownerId="u1" open onClose={vi.fn()} />
      </TestWrapper>
    );
    const note = screen.getByTestId('share-modal-link-access-note');
    expect(note).toHaveTextContent(
      'Anyone with the link can open this item after signing in, and can share it on. Links keep working until you turn them off.'
    );
    expect(note).not.toHaveTextContent('attached files');
  });

  it('does not promise an off switch to a file sharer who is not the owner', () => {
    render(
      <TestWrapper>
        <ShareDocumentModal id="file-1" name="a.pdf" type={InviteType.FabFile} ownerId="u2" open onClose={vi.fn()} />
      </TestWrapper>
    );
    expect(screen.getByTestId('share-modal-link-access-note')).toHaveTextContent(
      "Anyone with the link can open this item after signing in, and can share it on. Links don't expire."
    );
    expect(screen.queryByTestId('share-modal-turn-off-links-button')).not.toBeInTheDocument();
  });

  it('describes a bulk link as covering these items, without the attached-files wording', () => {
    renderModal([{ id: 'file-1', fileName: 'a.pdf' } as IFabFileDocument]);
    const note = screen.getByTestId('share-modal-link-access-note');
    expect(note).toHaveTextContent(
      "Anyone with the link can open these items after signing in, and can share it on. Links don't expire."
    );
    expect(note).not.toHaveTextContent('attached files');
  });

  it('tells a bulk notebook sharer the link reaches the notebooks and their shareable attached files', () => {
    render(
      <TestWrapper>
        <ShareDocumentModal
          sessions={[
            { id: 'notebook-1', name: 'One' } as ISessionDocument,
            { id: 'notebook-2', name: 'Two' } as ISessionDocument,
          ]}
          type={InviteType.Session}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>
    );
    expect(screen.getByTestId('share-modal-link-access-note')).toHaveTextContent(
      "Anyone with the link can open these notebooks after signing in, along with the attached files you're allowed to share. Links keep working until you turn them off from each notebook's Share menu."
    );
    expect(screen.queryByTestId('share-modal-turn-off-links-button')).not.toBeInTheDocument();
  });

  it('lets a file owner turn off links for that file after confirmation', async () => {
    render(
      <TestWrapper>
        <ShareDocumentModal id="file-1" name="a.pdf" type={InviteType.FabFile} ownerId="u1" open onClose={vi.fn()} />
      </TestWrapper>
    );
    await setupUser().click(screen.getByTestId('share-modal-turn-off-links-button'));
    mocks.confirm.mock.calls[0][0].onOk();
    expect(mocks.cancelInvite).toHaveBeenCalledWith({ id: 'file-1', type: InviteType.FabFile });
  });

  it('shows the whole generated link as text next to a labelled copy button', () => {
    const link = 'https://app.example.com/share/0123456789abcdef0123456789abcdef';
    mocks.shareData = { link };
    renderModal();
    expect(screen.getByTestId('share-modal-generated-link')).toHaveTextContent(link);
    expect(screen.getByTestId('share-modal-copy-button')).toHaveAccessibleName('Copy link');
  });

  it('turns off links for the document only after confirmation', async () => {
    renderModal();
    const user = setupUser();
    await user.click(screen.getByTestId('share-modal-turn-off-links-button'));

    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.cancelInvite).not.toHaveBeenCalled();
    mocks.confirm.mock.calls[0][0].onOk();
    expect(mocks.cancelInvite).toHaveBeenCalledWith({ id: 'notebook-1', type: InviteType.Session });
  });

  it('offers no off switch to a sharee, since the cancel route is owner-only', () => {
    renderModal(undefined, 'someone-else');
    expect(screen.queryByTestId('share-modal-turn-off-links-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('share-modal-link-access-note')).toHaveTextContent(
      "Anyone with the link can open this notebook after signing in, along with the attached files you're allowed to share. Links don't expire."
    );
  });

  it('offers no off switch for a bulk share', () => {
    renderModal([{ id: 'file-1', fileName: 'a.pdf' } as IFabFileDocument]);
    expect(screen.queryByTestId('share-modal-turn-off-links-button')).not.toBeInTheDocument();
  });
});

describe('ShareModal - By Users tab', () => {
  it('blocks more recipients than the invite route accepts without calling the API', async () => {
    const user = await openByUsersTab();
    for (let i = 0; i <= MAX_INVITE_RECIPIENTS; i++) {
      commitRecipient(`u${i}@example.com`);
    }
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(MAX_INVITE_RECIPIENTS_ERROR));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('caps the description at the server limit', async () => {
    await openByUsersTab();
    expect(screen.getByTestId('share-modal-description-input')).toHaveAttribute(
      'maxLength',
      String(MAX_INVITE_MESSAGE_LENGTH)
    );
  });

  it('fires the share request when a recipient is committed with Enter', async () => {
    const user = await openByUsersTab();
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() =>
      expect(mocks.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ recipients: ['friend@test.com'] }))
    );
  });

  it('fires the share request from the typed value alone, without pressing Enter', async () => {
    const user = await openByUsersTab();
    typeRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() =>
      expect(mocks.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ recipients: ['friend@test.com'] }))
    );
  });

  it('reports the server-resolved recipient count in the success toast, not the raw typed count', async () => {
    // Two typed recipients (an email and that same person's username) resolve server-side
    // to one unique person - the toast must say "1 recipient", not "2 recipients".
    mocks.mutateAsync.mockResolvedValue({ recipients: { pending: ['friend@test.com'] } });
    const user = await openByUsersTab();
    commitRecipient('friend@test.com');
    commitRecipient('friend');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith('Successfully shared My Notebook to 1 recipient')
    );
  });

  it('still fires the share request when currentUser has not loaded yet (regression guard)', async () => {
    mocks.currentUser = null;
    const user = await openByUsersTab();
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() =>
      expect(mocks.mutateAsync).toHaveBeenCalledWith(expect.objectContaining({ recipients: ['friend@test.com'] }))
    );
  });

  it('blocks self-sharing and surfaces one error, without ever calling the API', async () => {
    const user = await openByUsersTab();
    // Deliberately not pressing Enter: the Autocomplete's onChange filter already strips a
    // self-share chip on commit, so this exercises the submit-time backstop check instead
    // (the currentInputValue merge at handleShareSubmit), which is what surfaces this message.
    typeRecipient('me@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('You cannot share files to yourself'));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('blocks a case-varied self-share too, matching the server side case-insensitive resolution', async () => {
    // Regression guard: the server now resolves recipients case-insensitively, so a
    // differently-cased self-share must still be caught client-side or it would silently
    // create a real self-invite instead of erroring. Pressing Enter would route this through
    // the onChange filter instead (also fixed, but then the array is empty by submit time and
    // "Recipients is required" fires first) - the backstop path is what this test targets.
    const user = await openByUsersTab();
    typeRecipient('Me@Test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('You cannot share files to yourself'));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('the onChange filter also strips a case-varied self-share chip before submit', async () => {
    // Exercises the OTHER guard (the Autocomplete onChange filter, not the submit backstop):
    // committing a case-varied self-share with Enter must still end up with nothing to submit.
    const user = await openByUsersTab();
    commitRecipient('Me@Test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('Recipients is required'));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('shows exactly one error toast, with the server message, when the share request fails', async () => {
    rejectWith({ isAxiosError: true, response: { data: { message: 'File no longer exists' } } });
    const user = await openByUsersTab();
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith('File no longer exists'));
    expect(mocks.toast.error).toHaveBeenCalledTimes(1);
  });

  const files = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `file-${i + 1}`, fileName: `f${i + 1}.pdf` }) as IFabFileDocument);
  const allOk = async ({ ids }: { ids: string[] }) => ({
    results: ids.map(id => ({ id, ok: true, link: `https://app.example.com/share/t-${id}` })),
    okCount: ids.length,
  });

  it('shares a bulk selection with one batch request instead of one per item', async () => {
    mocks.batchShare.mockImplementation(allOk);
    const user = await openByUsersTab(files(5));
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith('Successfully shared 5 files'));
    expect(mocks.batchShare).toHaveBeenCalledTimes(1);
    expect(mocks.batchShare).toHaveBeenCalledWith(
      expect.objectContaining({
        type: InviteType.FabFile,
        ids: ['file-1', 'file-2', 'file-3', 'file-4', 'file-5'],
        recipients: ['friend@test.com'],
      })
    );
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('splits a selection larger than MAX_BULK_ITEMS into one request per chunk', async () => {
    mocks.batchShare.mockImplementation(allOk);
    const user = await openByUsersTab(files(MAX_BULK_ITEMS + 1));
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.batchShare).toHaveBeenCalledTimes(2));
    expect(mocks.batchShare.mock.calls[0][0].ids).toHaveLength(MAX_BULK_ITEMS);
    expect(mocks.batchShare.mock.calls[1][0].ids).toEqual([`file-${MAX_BULK_ITEMS + 1}`]);
  });

  it('aggregates per-item failures from the batch response into one warning toast', async () => {
    mocks.batchShare.mockResolvedValue({
      results: [
        { id: 'file-1', ok: true, link: 'https://app.example.com/share/t1' },
        { id: 'file-2', ok: false, error: 'Could not find a user for: x' },
      ],
      okCount: 1,
    });
    const user = await openByUsersTab(files(2));
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledWith('Shared 1 file, but 1 failed: f2.pdf'));
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it('reports a rate-limited batch with what was and was not shared', async () => {
    mocks.batchShare.mockResolvedValue({
      results: [
        { id: 'file-1', ok: true, link: 'https://app.example.com/share/t1' },
        { id: 'file-2', ok: false, rateLimited: true, error: 'Too many invitations. Try again later.' },
        { id: 'file-3', ok: false, rateLimited: true, error: 'Too many invitations. Try again later.' },
      ],
      okCount: 1,
      rateLimitMessage: 'Too many invitations. Try again later.',
    });
    const user = await openByUsersTab(files(3));
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        'Too many invitations. Try again later. Shared 1 of 3 files. Not shared: f2.pdf, f3.pdf'
      )
    );
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it('does not send later chunks once a chunk is refused by the rate limit', async () => {
    mocks.batchShare.mockRejectedValue({
      isAxiosError: true,
      response: { status: 429, data: { message: 'Slow down.' } },
    });
    const user = await openByUsersTab(files(MAX_BULK_ITEMS + 1));
    commitRecipient('friend@test.com');
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledTimes(1));
    expect(mocks.toast.error.mock.calls[0][0]).toMatch(/^Slow down\. Shared 0 of 101 files\./);
    expect(mocks.batchShare).toHaveBeenCalledTimes(1);
  });
});

describe('ShareModal - Shared To list', () => {
  // GET /api/users/:id withholds email from a non-admin viewer: this is the public profile shape.
  const publicProfile = { id: 'u2', username: 'recipient-b', name: 'Bee' };

  const renderWithRecipient = async (queryClient = createQueryClient()) => {
    render(
      <TestWrapper queryClient={queryClient}>
        <ShareDocumentModal
          id="notebook-1"
          name="My Notebook"
          type={InviteType.Session}
          ownerId="u1"
          users={[{ userId: 'u2', permissions: [] }]}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>
    );
    await setupUser().click(screen.getByText('By Users'));
  };

  beforeEach(() => {
    mocks.getUser.mockReset();
    mocks.confirm.mockReset();
  });

  it('labels a recipient whose email the owner cannot see', async () => {
    mocks.getUser.mockReturnValue(publicProfile);
    await renderWithRecipient();

    expect(screen.getByTestId('share-modal-recipient-chip')).toHaveTextContent('recipient-b');
  });

  it('labels a recipient that cannot be loaded as an unknown user', async () => {
    mocks.getUser.mockReturnValue(undefined);
    await renderWithRecipient();

    expect(screen.getByTestId('share-modal-recipient-chip')).toHaveTextContent('Unknown user');
  });

  it('names the recipient in the revoke confirmation', async () => {
    mocks.getUser.mockReturnValue(publicProfile);
    const queryClient = createQueryClient();
    queryClient.setQueryData(['users', 'u2'], publicProfile);
    await renderWithRecipient(queryClient);

    fireEvent.click(screen.getByTestId('share-modal-recipient-revoke-btn'));

    expect(mocks.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'Are you sure you want to revoke sharing for recipient-b?' })
    );
  });
});

describe('ShareModal - bulk By Link tab', () => {
  it('shows the rate-limit reason when link generation partially succeeds', async () => {
    mocks.batchShare.mockResolvedValue({
      results: [
        { id: 'file-1', ok: true, link: 'https://app.example.com/share/t1' },
        { id: 'file-2', ok: false, rateLimited: true },
      ],
      okCount: 1,
      rateLimitMessage: 'Too many invitations. Try again later.',
    });
    renderModal([
      { id: 'file-1', fileName: 'a.pdf' } as IFabFileDocument,
      { id: 'file-2', fileName: 'b.pdf' } as IFabFileDocument,
    ]);
    await setupUser().click(screen.getByTestId('share-modal-submit-button'));
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        'Too many invitations. Try again later. Generated links for 1 of 2 files. No link for: b.pdf'
      )
    );
    expect(screen.getByTestId('share-modal-generated-link')).toHaveTextContent('/share/t1');
  });

  it('generates every link with one batch request and combines them into one share link', async () => {
    mocks.batchShare.mockResolvedValue({
      results: [
        { id: 'file-1', ok: true, link: 'https://app.example.com/share/t1' },
        { id: 'file-2', ok: true, link: 'https://app.example.com/share/t2' },
      ],
      okCount: 2,
    });
    renderModal([
      { id: 'file-1', fileName: 'a.pdf' } as IFabFileDocument,
      { id: 'file-2', fileName: 'b.pdf' } as IFabFileDocument,
    ]);
    await setupUser().click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() =>
      expect(screen.getByTestId('share-modal-generated-link')).toHaveTextContent('https://app.example.com/share/t1,t2')
    );
    expect(mocks.batchShare).toHaveBeenCalledTimes(1);
    expect(mocks.batchShare).toHaveBeenCalledWith(
      expect.objectContaining({ ids: ['file-1', 'file-2'], recipients: [] })
    );
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });
});

describe('ShareModal - Email tab', () => {
  const openEmailTab = async () => {
    render(
      <TestWrapper>
        <ShareDocumentModal id="file-1" name="a.pdf" type={InviteType.FabFile} ownerId="u1" open onClose={vi.fn()} />
      </TestWrapper>
    );
    const user = setupUser();
    await user.click(screen.getByText('Email'));
    return user;
  };

  const addRecipients = (count: number) => {
    for (let i = 0; i < count; i++) {
      commitRecipient(`u${i}@example.com`);
    }
  };

  it('blocks more recipients than the server accepts without calling the API', async () => {
    const user = await openEmailTab();
    addRecipients(MAX_EMAIL_RECIPIENTS + 1);
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledWith(MAX_EMAIL_RECIPIENTS_ERROR));
    expect(mocks.apiPost).not.toHaveBeenCalled();
  });

  it('sends a recipient list at the maximum', async () => {
    mocks.apiPost.mockResolvedValue({ data: { success: true, message: 'sent' } });
    const user = await openEmailTab();
    addRecipients(MAX_EMAIL_RECIPIENTS);
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() => expect(mocks.apiPost).toHaveBeenCalledTimes(1));
    expect(mocks.apiPost.mock.calls[0][1].recipients).toHaveLength(MAX_EMAIL_RECIPIENTS);
  });

  it('shows the server message when the send is refused', async () => {
    mocks.apiPost.mockRejectedValue({
      isAxiosError: true,
      response: { status: 429, data: { message: 'Email limit reached. Try again in 1800 seconds.' } },
    });
    const user = await openEmailTab();
    addRecipients(1);
    await user.click(screen.getByTestId('share-modal-submit-button'));

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith('Email limit reached. Try again in 1800 seconds.')
    );
  });

  it('caps the personal message at the server limit', async () => {
    await openEmailTab();
    expect(screen.getByTestId('share-modal-email-message-input')).toHaveAttribute(
      'maxLength',
      String(MAX_EMAIL_MESSAGE_LENGTH)
    );
  });

  it('shows how much of the message limit is used', async () => {
    const user = await openEmailTab();
    expect(screen.getByTestId('share-modal-email-message-count')).toHaveTextContent(`0/${MAX_EMAIL_MESSAGE_LENGTH}`);
    await user.type(screen.getByTestId('share-modal-email-message-input'), 'hello');
    expect(screen.getByTestId('share-modal-email-message-count')).toHaveTextContent(`5/${MAX_EMAIL_MESSAGE_LENGTH}`);
  });
});

describe('ShareModal - member roles', () => {
  const linkJoiner = { userId: 'u2', permissions: [Permission.read, Permission.share] };
  type MemberSnapshot = Pick<ISessionDocument, 'users'>;
  type RoleCallbacks = { onSuccess: (session: MemberSnapshot) => void };

  const deferMembers = () => {
    let resolve!: (session: MemberSnapshot) => void;
    const promise = new Promise<MemberSnapshot>(complete => {
      resolve = complete;
    });
    return { promise, resolve };
  };

  const chooseEdit = async () => {
    const user = setupUser();
    await user.click(screen.getByTestId('share-modal-member-role-select'));
    await user.click(await screen.findByTestId('share-modal-member-role-edit'));
  };

  const editedMembers = { users: [{ ...linkJoiner, permissions: [...linkJoiner.permissions, Permission.update] }] };

  const renderNotebook = (ownerId = 'u1') =>
    render(
      <TestWrapper>
        <ShareDocumentModal
          id="notebook-1"
          name="My Notebook"
          type={InviteType.Session}
          ownerId={ownerId}
          users={[linkJoiner]}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>
    );

  beforeEach(() => {
    mocks.getUser.mockReturnValue({ id: 'u2', username: 'recipient-b' });
  });

  it('shows the owner each member on the link tab, starting a link join at view', () => {
    renderNotebook();

    expect(screen.getByTestId('share-modal-recipient-chip')).toHaveTextContent('recipient-b');
    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can view');
  });

  it("grants edit by adding update to the member's permissions", async () => {
    mocks.setMemberPermissions.mockImplementation((_variables: unknown, options: RoleCallbacks) => {
      options.onSuccess(editedMembers);
    });
    renderNotebook();
    const user = setupUser();

    await user.click(screen.getByTestId('share-modal-member-role-select'));
    await user.click(await screen.findByTestId('share-modal-member-role-edit'));

    expect(mocks.setMemberPermissions).toHaveBeenCalledWith(
      { sessionId: 'notebook-1', userId: 'u2', permissions: [Permission.read, Permission.share, Permission.update] },
      expect.any(Object)
    );
    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can edit');
  });

  it('takes edit away by dropping update and keeping read', async () => {
    const editor = { userId: 'u2', permissions: [Permission.read, Permission.share, Permission.update] };
    mocks.setMemberPermissions.mockImplementation((vars, options) =>
      options.onSuccess({ users: [{ ...editor, permissions: vars.permissions }] })
    );
    render(
      <TestWrapper>
        <ShareDocumentModal
          id="notebook-1"
          name="My Notebook"
          type={InviteType.Session}
          ownerId="u1"
          users={[editor]}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>
    );
    const user = setupUser();

    await user.click(screen.getByTestId('share-modal-member-role-select'));
    await user.click(await screen.findByTestId('share-modal-member-role-view'));

    expect(mocks.setMemberPermissions).toHaveBeenCalledWith(
      { sessionId: 'notebook-1', userId: 'u2', permissions: [Permission.read, Permission.share] },
      expect.any(Object)
    );
    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can view');
  });

  it('keeps the old role and shows the error when the server refuses the change', async () => {
    mocks.setMemberPermissions.mockImplementation((_vars, options) => options.onError(new Error('policy')));
    renderNotebook();
    const user = setupUser();

    await user.click(screen.getByTestId('share-modal-member-role-select'));
    await user.click(await screen.findByTestId('share-modal-member-role-edit'));

    expect(mocks.toast.error).toHaveBeenCalled();
    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can view');
  });

  it('re-reads the members on open, so a link join after the list loaded shows up', async () => {
    mocks.getSession.mockResolvedValue({ id: 'notebook-1', users: [linkJoiner] });
    render(
      <TestWrapper>
        <ShareDocumentModal
          id="notebook-1"
          name="My Notebook"
          type={InviteType.Session}
          ownerId="u1"
          users={[]}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>
    );

    expect(await screen.findByTestId('share-modal-member-role-select')).toHaveTextContent('Can view');
    expect(mocks.getSession).toHaveBeenCalledWith('notebook-1');
  });

  it('gives a sharee who is not the owner no role control', () => {
    renderNotebook('someone-else');

    expect(screen.queryByTestId('share-modal-member-role-select')).not.toBeInTheDocument();
  });

  it('keeps the successful role change when the open-time member read arrives later', async () => {
    const initialRead = deferMembers();
    mocks.getSession.mockReturnValueOnce(initialRead.promise);
    mocks.setMemberPermissions.mockImplementation((_variables: unknown, options: RoleCallbacks) => {
      options.onSuccess(editedMembers);
    });
    renderNotebook();
    await chooseEdit();
    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can edit');

    await act(async () => initialRead.resolve({ users: [{ ...linkJoiner }] }));

    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can edit');
  });

  it('applies the role response when a member read replaced the original row while the write was pending', async () => {
    const initialRead = deferMembers();
    mocks.getSession.mockReturnValueOnce(initialRead.promise);
    let finishRole!: RoleCallbacks['onSuccess'];
    mocks.setMemberPermissions.mockImplementation((_variables: unknown, options: RoleCallbacks) => {
      finishRole = options.onSuccess;
    });
    renderNotebook();
    await chooseEdit();
    await act(async () => initialRead.resolve({ users: [{ ...linkJoiner }] }));
    await act(async () => finishRole(editedMembers));

    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can edit');
  });

  it('uses the authoritative membership list returned by the role write', async () => {
    mocks.setMemberPermissions.mockImplementation((_variables: unknown, options: RoleCallbacks) => {
      options.onSuccess({ users: [...editedMembers.users, { userId: 'u3', permissions: [Permission.read] }] });
    });
    renderNotebook();
    await chooseEdit();

    expect(screen.getAllByTestId('share-modal-member-role-select')).toHaveLength(2);
    expect(screen.getAllByTestId('share-modal-member-role-select')[0]).toHaveTextContent('Can edit');
  });

  it('does not apply an old notebook role response to a different open notebook', async () => {
    const firstRead = deferMembers();
    const nextRead = deferMembers();
    mocks.getSession.mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(nextRead.promise);
    let finishRole!: RoleCallbacks['onSuccess'];
    mocks.setMemberPermissions.mockImplementation((_variables: unknown, options: RoleCallbacks) => {
      finishRole = options.onSuccess;
    });
    const modal = renderNotebook();
    await chooseEdit();
    modal.rerender(
      <TestWrapper>
        <ShareDocumentModal
          id="notebook-2"
          name="Other notebook"
          type={InviteType.Session}
          ownerId="u1"
          users={[linkJoiner]}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>
    );
    await act(async () => nextRead.resolve({ users: [{ ...linkJoiner }] }));
    await act(async () => finishRole(editedMembers));

    expect(screen.getByTestId('share-modal-member-role-select')).toHaveTextContent('Can view');
  });

  it('waits for a successful revocation and does not restore that member from a late open-time read', async () => {
    const initialRead = deferMembers();
    mocks.getSession.mockReturnValueOnce(initialRead.promise);
    renderNotebook();
    await setupUser().click(screen.getByTestId('share-modal-recipient-revoke-btn'));
    const confirmation = mocks.confirm.mock.calls.at(-1)?.[0] as { onOk: () => void | Promise<void> };
    await act(async () => {
      await confirmation.onOk();
    });
    expect(screen.getByTestId('share-modal-recipient-chip')).toBeInTheDocument();

    const completion = mocks.revokeSharing.mock.calls.at(-1)?.[1] as { onSuccess: () => void };
    await act(async () => completion.onSuccess());
    expect(screen.queryByTestId('share-modal-recipient-chip')).not.toBeInTheDocument();
    await act(async () => initialRead.resolve({ users: [{ ...linkJoiner }] }));

    expect(screen.queryByTestId('share-modal-recipient-chip')).not.toBeInTheDocument();
  });

  it('retains the member and reports the error when revocation fails', async () => {
    mocks.revokeSharing.mockImplementation(() => {
      mocks.revokeSharingOptions?.onError?.();
    });
    renderNotebook();
    await setupUser().click(screen.getByTestId('share-modal-recipient-revoke-btn'));
    const confirmation = mocks.confirm.mock.calls.at(-1)?.[0] as { onOk: () => void | Promise<void> };
    await act(async () => {
      await confirmation.onOk();
    });

    expect(mocks.toast.error).toHaveBeenCalledWith('Failed to revoke user sharing permission');
    expect(screen.getByTestId('share-modal-recipient-chip')).toBeInTheDocument();
  });

  it.each(['before', 'after'])('ignores a revocation confirmed %s switching notebooks', async timing => {
    const firstRead = deferMembers();
    const nextRead = deferMembers();
    mocks.getSession.mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(nextRead.promise);
    const modal = renderNotebook();
    await setupUser().click(screen.getByTestId('share-modal-recipient-revoke-btn'));
    const confirmation = mocks.confirm.mock.calls.at(-1)?.[0] as { onOk: () => void };
    if (timing === 'before') act(() => confirmation.onOk());

    modal.rerender(
      <TestWrapper>
        <ShareDocumentModal
          id="notebook-2"
          name="Other notebook"
          type={InviteType.Session}
          ownerId="u1"
          users={[linkJoiner]}
          open
          onClose={vi.fn()}
        />
      </TestWrapper>
    );
    await act(async () => nextRead.resolve({ users: [{ ...linkJoiner }] }));
    if (timing === 'after') act(() => confirmation.onOk());
    const completion = mocks.revokeSharing.mock.calls.at(-1)?.[1] as { onSuccess: () => void };
    act(() => completion.onSuccess());

    expect(mocks.revokeSharing).toHaveBeenCalledWith(
      { type: InviteType.Session, id: 'notebook-1', userId: 'u2' },
      expect.any(Object)
    );
    expect(screen.getByTestId('share-modal-recipient-chip')).toBeInTheDocument();
  });

  it.each(['role', 'revoke'])('disables both membership controls while a %s change is pending', async pending => {
    mocks.memberRolePending = pending === 'role';
    mocks.revokeSharingPending = pending === 'revoke';
    renderNotebook();

    expect(within(screen.getByTestId('share-modal-member-role-select')).getByRole('combobox')).toBeDisabled();
    expect(screen.getByTestId('share-modal-recipient-revoke-btn')).toBeDisabled();
    fireEvent.click(screen.getByTestId('share-modal-recipient-revoke-btn'));
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it.each([InviteType.Session, InviteType.FabFile])(
    'serializes %s revocations outside notebook-owner role controls',
    async type => {
      mocks.revokeSharingPending = true;
      render(
        <TestWrapper>
          <ShareDocumentModal
            id="shared-resource"
            name="Shared resource"
            type={type}
            ownerId={type === InviteType.FabFile ? 'u1' : 'someone-else'}
            users={[linkJoiner]}
            open
            onClose={vi.fn()}
          />
        </TestWrapper>
      );

      await setupUser().click(screen.getByText('By Users'));
      const removeMember = screen.getByTestId('share-modal-recipient-revoke-btn');
      expect(removeMember).toBeDisabled();
      fireEvent.click(removeMember);
      expect(mocks.confirm).not.toHaveBeenCalled();
    }
  );
});

describe('ShareModal - dialog semantics', () => {
  it('exposes a modal dialog named after its visible title', () => {
    renderModal();
    const dialog = screen.getByRole('dialog', { name: /^Share Notebook - / });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toContainElement(screen.getByRole('heading', { level: 2 }));
  });

  it('names the dialog for non-notebook types too', () => {
    renderModal([{ id: 'f1', fileName: 'a.txt' } as IFabFileDocument]);
    expect(screen.getByRole('dialog', { name: /^Share / })).toHaveAttribute('aria-modal', 'true');
  });

  it('keeps the title and close button outside the scrolling body', () => {
    renderModal();
    const body = screen.getByTestId('share-modal-body');
    expect(body).toContainElement(screen.getByTestId('share-modal-submit-button'));
    expect(body).not.toContainElement(screen.getByRole('heading', { level: 2 }));
    expect(body).not.toContainElement(screen.getByRole('button', { name: /close/i }));
    expect(getComputedStyle(body).overflowY).toBe('auto');
    expect(getComputedStyle(screen.getByRole('dialog')).maxHeight).toBe('calc(100dvh - 32px)');
  });
});

describe('ShareModal Escape handling', () => {
  const renderNotebook = (onClose: () => void) =>
    render(
      <TestWrapper>
        <ShareDocumentModal
          id="notebook-1"
          name="My Notebook"
          type={InviteType.Session}
          ownerId="u1"
          open
          onClose={onClose}
        />
      </TestWrapper>
    );

  it('closes only the open Space list, then the dialog on a second Escape', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderNotebook(onClose);
    const picker = screen.getByTestId('space-picker-stub');
    await user.click(picker);
    expect(picker).toHaveAttribute('aria-expanded', 'true');

    await user.keyboard('{Escape}');
    expect(picker).toHaveAttribute('aria-expanded', 'false');
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
