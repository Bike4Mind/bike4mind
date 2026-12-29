// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { OrgArtifactSummary } from '@bike4mind/common';
import { OrgArtifactAccessDialog } from './OrgArtifactAccessDialog';
import { ShareWithOrganizationDialog, describeNotes } from './ShareWithOrganizationDialog';
import { UpdateOrgArtifactDialog } from './UpdateOrgArtifactDialog';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: h.get, post: h.post, put: h.put, delete: h.delete },
}));
vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post, put: h.put, delete: h.delete } }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn(), Link: 'a' }));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderDialog = (dialog: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>{dialog}</CssVarsProvider>
    </QueryClientProvider>
  );
const choose = async (testId: string, option: string) => {
  fireEvent.click(screen.getByTestId(testId));
  fireEvent.click(await screen.findByRole('option', { name: option }));
};
const refusal = (status: number, data: Record<string, unknown>) =>
  Object.assign(new Error('refused'), { isAxiosError: true, response: { status, data } });

const PREVIEW = {
  data: {
    document: { html: '<p>Hi</p>', links: [] },
    notes: { interactive: false, missingImages: 0, missingStyles: 0, oversizedStyles: 0 },
  },
};
const COPY: OrgArtifactSummary = {
  id: 'copy-1',
  title: 'Quarterly plan',
  organization: { id: 'org-1', name: 'Acme' },
  role: 'manage',
  currentVersion: 4,
  updatedAt: '2026-11-01T00:00:00.000Z',
  updatedBy: { id: 'u-2', name: 'Priya' },
  deletedAt: null,
};

beforeEach(() => {
  Object.values(h).forEach(mock => mock.mockReset());
});

describe('describeNotes', () => {
  const none = { interactive: false, missingImages: 0, missingStyles: 0, oversizedStyles: 0 };
  it('says nothing when everything is included', () => expect(describeNotes(none)).toEqual([]));
  it('names what is left out', () => {
    expect(describeNotes({ interactive: true, missingImages: 2, missingStyles: 0, oversizedStyles: 0 })).toEqual([
      "Interactive parts won't work in the copy.",
      "2 images from other sites won't be included.",
    ]);
    expect(describeNotes({ ...none, missingImages: 1, missingStyles: 3 })).toEqual([
      "1 image and 3 fonts or styles from other sites won't be included.",
    ]);
  });
  it('says when styling was too large, apart from what comes from other sites', () => {
    const tooLarge = 'Some styling was too large to include, so the page may look different.';
    expect(describeNotes({ ...none, oversizedStyles: 2 })).toEqual([tooLarge]);
    expect(describeNotes({ ...none, missingStyles: 1, oversizedStyles: 1 })).toEqual([
      "1 font or style from other sites won't be included.",
      tooLarge,
    ]);
  });
});

describe('ShareWithOrganizationDialog', () => {
  const organizations = [
    { id: 'org-1', name: 'Acme' },
    { id: 'org-2', name: 'Globex' },
  ];
  const renderShare = () => {
    const onClose = vi.fn();
    renderDialog(
      <ShareWithOrganizationDialog
        artifact={{ id: 'a-1', title: 'Plan', version: 3 }}
        organizations={organizations}
        onClose={onClose}
      />
    );
    return onClose;
  };

  it('shares the previewed version, private unless everyone is given access', async () => {
    h.post.mockImplementation(async (url: string) =>
      url.endsWith('/preview') ? PREVIEW : { data: { id: 'copy-1', currentVersion: 1 } }
    );
    const onClose = renderShare();
    const share = screen.getByTestId('org-artifact-share-confirm-btn');
    expect(share).toBeDisabled();
    await waitFor(() => expect(share).toBeEnabled());
    fireEvent.click(share);

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(h.post).toHaveBeenLastCalledWith('/api/org-artifacts', {
      artifactId: 'a-1',
      version: 3,
      organizationId: 'org-1',
      everyoneRole: null,
    });
  });

  it('prepares the copy again for another organization, and sends the chosen access', async () => {
    h.post.mockImplementation(async (url: string) =>
      url.endsWith('/preview') ? PREVIEW : { data: { id: 'copy-1', currentVersion: 1 } }
    );
    renderShare();
    await choose('org-artifact-share-org-select', 'Globex');
    await choose('org-artifact-share-everyone-select', 'Can view');
    const share = screen.getByTestId('org-artifact-share-confirm-btn');
    await waitFor(() => expect(share).toBeEnabled());
    fireEvent.click(share);
    await waitFor(() =>
      expect(h.post).toHaveBeenLastCalledWith(
        '/api/org-artifacts',
        expect.objectContaining({ organizationId: 'org-2', everyoneRole: 'view' })
      )
    );
  });

  it('gives the reason when the artifact cannot be shared', async () => {
    const error = 'This artifact is too large to share. The limit is 5 MB.';
    h.post.mockRejectedValue(refusal(422, { error }));
    renderShare();
    expect(await screen.findByTestId('org-artifact-share-error')).toHaveTextContent(error);
    expect(screen.getByTestId('org-artifact-share-confirm-btn')).toBeDisabled();
  });
});

describe('UpdateOrgArtifactDialog', () => {
  const renderUpdate = () => {
    const handlers = { onClose: vi.fn(), onUpdated: vi.fn(), onShowTheirs: vi.fn() };
    h.get.mockImplementation(async (url: string) =>
      url.includes('/versions')
        ? { data: { data: [{ version: 6 }, { version: 7 }, {}] } }
        : {
            data: {
              artifacts: [
                { rowKind: 'artifact', id: 'a-1', type: 'html', title: 'My plan', version: 7 },
                { rowKind: 'artifact', id: 'a-2', type: 'html', title: 'My plan', version: 1 },
              ],
              pagination: { total: 2, limit: 20, offset: 0, hasMore: false },
            },
          }
    );
    h.post.mockResolvedValue(PREVIEW);
    renderDialog(<UpdateOrgArtifactDialog artifact={COPY} baseVersion={3} {...handlers} />);
    return handlers;
  };
  const chooseArtifact = async () => {
    fireEvent.mouseDown(screen.getByTestId('org-artifact-update-artifact-input'));
    fireEvent.click((await screen.findAllByRole('option', { name: 'My plan' }))[0]);
    await waitFor(() => expect(screen.getByTestId('org-artifact-update-confirm-btn')).toBeEnabled());
  };

  // The copy is already at version 4, so sending its latest instead of the one on screen fails here.
  it('sends the chosen artifact, its version and the version being replaced', async () => {
    const { onUpdated } = renderUpdate();
    expect(screen.getByTestId('org-artifact-update-confirm-btn')).toBeDisabled();
    await chooseArtifact();
    expect(screen.getByTestId('org-artifact-update-version-select')).toHaveTextContent('Version 7, latest');
    await choose('org-artifact-update-version-select', 'Version 6');
    h.put.mockResolvedValue({ data: { id: 'copy-1', currentVersion: 5 } });
    await waitFor(() => expect(screen.getByTestId('org-artifact-update-confirm-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('org-artifact-update-confirm-btn'));

    await waitFor(() => expect(onUpdated).toHaveBeenCalledWith(5));
    expect(h.put).toHaveBeenCalledWith('/api/org-artifacts/copy-1', { artifactId: 'a-1', version: 6, baseVersion: 3 });
  });

  it('says when the artifacts could not load, instead of finding none', async () => {
    h.get.mockRejectedValue(refusal(400, {}));
    renderDialog(
      <UpdateOrgArtifactDialog
        artifact={COPY}
        baseVersion={4}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onShowTheirs={vi.fn()}
      />
    );
    // The library query retries before it gives up.
    expect(await screen.findByTestId('org-artifact-load-error', {}, { timeout: 10_000 })).toHaveTextContent(
      "Couldn't load this."
    );
  }, 15_000);

  it('never overwrites a newer update; it offers to show that one', async () => {
    const { onUpdated, onShowTheirs } = renderUpdate();
    await chooseArtifact();
    const error = 'Priya updated this while you were choosing. Check their version first.';
    h.put.mockRejectedValue(refusal(409, { errorCode: 'org_artifact_version_replaced', error }));
    fireEvent.click(screen.getByTestId('org-artifact-update-confirm-btn'));

    fireEvent.click(await screen.findByTestId('org-artifact-update-show-theirs-btn'));
    expect(screen.getByTestId('org-artifact-update-error')).toHaveTextContent(error);
    expect(screen.queryByTestId('org-artifact-update-confirm-btn')).not.toBeInTheDocument();
    expect(onShowTheirs).toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
  });
});

describe('OrgArtifactAccessDialog', () => {
  const ACCESS = {
    data: {
      everyoneRole: null,
      members: [
        { id: 'u-1', name: 'Sam Lee', role: 'manage', alwaysManages: true },
        { id: 'u-2', name: 'Priya', role: null, alwaysManages: false },
      ],
    },
  };

  it('fixes owners and managers at Can manage, and saves each other choice as it is made', async () => {
    h.get.mockResolvedValue(ACCESS);
    h.put.mockResolvedValue({});
    renderDialog(<OrgArtifactAccessDialog artifact={COPY} isSharingOn onClose={vi.fn()} />);
    expect(await screen.findByTestId('org-artifact-access-always-u-1')).toHaveTextContent('Always can manage');
    expect(screen.queryByTestId('org-artifact-access-member-u-1')).not.toBeInTheDocument();

    await choose('org-artifact-access-member-u-2', 'Can edit');
    await waitFor(() =>
      expect(h.put).toHaveBeenCalledWith('/api/org-artifacts/copy-1/access', {
        target: 'member',
        userId: 'u-2',
        role: 'edit',
      })
    );
  });

  it('says a change failed even when the dialog was closed first', async () => {
    h.get.mockResolvedValue(ACCESS);
    let refuse: (reason: unknown) => void = () => undefined;
    h.put.mockReturnValue(new Promise((_resolve, reject) => (refuse = reject)));
    const { unmount } = renderDialog(<OrgArtifactAccessDialog artifact={COPY} isSharingOn onClose={vi.fn()} />);
    await screen.findByTestId('org-artifact-access-member-u-2');
    await choose('org-artifact-access-member-u-2', 'Can edit');
    await waitFor(() => expect(h.put).toHaveBeenCalled());
    unmount();
    refuse(refusal(500, {}));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Could not change access'));
  });

  it('only offers to lower access while sharing is off', async () => {
    const members = [{ id: 'u-2', name: 'Priya', role: 'edit', alwaysManages: false }];
    h.get.mockResolvedValue({ data: { everyoneRole: null, members } });
    renderDialog(<OrgArtifactAccessDialog artifact={COPY} isSharingOn={false} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('org-artifact-access-member-u-2'));
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(['No access', 'Can view', 'Can edit']);
  });

  it('only offers to lower access for everyone while sharing is off', async () => {
    h.get.mockResolvedValue({ data: { everyoneRole: 'view', members: [] } });
    renderDialog(<OrgArtifactAccessDialog artifact={COPY} isSharingOn={false} onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('org-artifact-access-everyone-select'));
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(['No access', 'Can view']);
  });

  it('never offers Can manage to everyone', async () => {
    h.get.mockResolvedValue(ACCESS);
    renderDialog(<OrgArtifactAccessDialog artifact={COPY} isSharingOn onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTestId('org-artifact-access-everyone-select'));
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    expect(options.map(option => option.textContent)).toEqual(['No access', 'Can view', 'Can edit']);
  });
});
