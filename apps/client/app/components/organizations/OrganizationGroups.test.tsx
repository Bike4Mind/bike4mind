import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes';
import { IOrganizationDocument, IUserDocument, WithId } from '@bike4mind/common';
import OrganizationGroups from './OrganizationGroups';

const fetchOrganizationGroups = vi.fn();
const unassignGroupMember = vi.fn();
const setOrganizationAdmins = vi.fn();
const setOrganizationPublishers = vi.fn();
const assignGroupMember = vi.fn();
const renameOrganizationGroup = vi.fn();
const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const createStandardGroup = vi.fn();

vi.mock('@tanstack/react-router', () => ({ useBlocker: () => ({ status: 'idle' }) }));
vi.mock('@client/app/utils/groupsAPICalls', () => ({
  fetchOrganizationGroups: (...args: unknown[]) => fetchOrganizationGroups(...args),
  assignGroupMember: (...args: unknown[]) => assignGroupMember(...args),
  unassignGroupMember: (...args: unknown[]) => unassignGroupMember(...args),
  renameOrganizationGroup: (...args: unknown[]) => renameOrganizationGroup(...args),
  setOrganizationAdmins: (...args: unknown[]) => setOrganizationAdmins(...args),
  setOrganizationPublishers: (...args: unknown[]) => setOrganizationPublishers(...args),
  createStandardGroup: (...args: unknown[]) => createStandardGroup(...args),
}));

const viewer = vi.hoisted(() => ({ current: { id: 'owner1', isAdmin: true } as Record<string, unknown> }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: viewer.current }) }));
vi.mock('./GroupProjectSharing', () => ({
  GroupProjectSharing: () => <div data-testid="group-project-sharing-stub" />,
}));

// `owner1` mirrors the real hook, which appends organization.userId to the member list even though
// the owner is never a users[] row. Without it here the picker filter would be a no-op in tests.
const members: IUserDocument[] = [
  { id: 'u1', name: 'Alice', email: 'alice@acme.test' },
  { id: 'u2', name: 'Bob', email: 'bob@acme.test' },
  { id: 'owner1', name: 'Olivia Owner', email: 'olivia@acme.test' },
] as unknown as IUserDocument[];

vi.mock('@client/app/hooks/data/user', () => ({
  useGetOrganizationUsers: () => ({ data: members }),
}));

vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }));

type ToastOptions = { action?: { label: string; onClick: () => void } } | undefined;
const lastToast = () => {
  const [message, options] = toastSuccess.mock.calls.at(-1) as [string, ToastOptions];
  return { message, options };
};

const appTheme = extendTheme({ ...getThemeConfig() });
const renderGroups = (org: WithId<IOrganizationDocument>, canSetAdmins: boolean) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = (children: ReactNode) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
    </QueryClientProvider>
  );
  const result = render(wrapper(<OrganizationGroups organization={org} canSetAdmins={canSetAdmins} />));
  return { ...result, queryClient, wrapper };
};

// `users` carries the real member rows. The billing owner is deliberately NOT among them (the
// server never puts the owner in users[]), which is what the picker filter keys on.
//
// `permissions: ['read']` is load-bearing, not decoration: the admins picker offers only rows that
// CONFER membership, matching what the appointment route accepts (#2005). Every app write path
// persists ['read'], so this is the realistic row - a bare `{ userId }` is the out-of-band shape
// covered on its own below.
const org = {
  id: 'org1',
  name: 'Acme',
  personal: false,
  adminUserIds: [],
  userId: 'owner1',
  users: [
    { userId: 'u1', permissions: ['read'] },
    { userId: 'u2', permissions: ['read'] },
  ],
} as unknown as WithId<IOrganizationDocument>;

describe('OrganizationGroups', () => {
  beforeEach(() => {
    fetchOrganizationGroups.mockReset();
    unassignGroupMember.mockReset();
    fetchOrganizationGroups.mockResolvedValue([]);
    unassignGroupMember.mockResolvedValue(undefined);
    setOrganizationAdmins.mockReset().mockResolvedValue(undefined);
    setOrganizationPublishers.mockReset().mockResolvedValue([]);
    assignGroupMember.mockReset().mockResolvedValue(undefined);
    renameOrganizationGroup
      .mockReset()
      .mockImplementation(async (_organizationId: string, id: string, name: string) => ({
        id,
        name,
        type: 'sales',
        organizationId: 'org1',
      }));
    toastSuccess.mockReset();
    toastError.mockReset();
    createStandardGroup.mockReset().mockResolvedValue(undefined);
  });

  it('offers project sharing to a full admin but not to an orgs:manage delegate', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: [], memberCount: 0 },
    ]);
    viewer.current = { id: 'owner1', isAdmin: true };
    const first = renderGroups(org, false);
    await waitFor(() => expect(screen.getByTestId('org-group-card-sales')).toBeInTheDocument());
    expect(screen.getByTestId('group-project-sharing-stub')).toBeInTheDocument();
    first.unmount();

    viewer.current = { id: 'delegate', isAdmin: false, adminPermissions: ['orgs:manage'] };
    renderGroups(org, false);
    await waitFor(() => expect(screen.getByTestId('org-group-card-sales')).toBeInTheDocument());
    expect(screen.queryByTestId('group-project-sharing-stub')).toBeNull();
    viewer.current = { id: 'owner1', isAdmin: true };
  });

  it('renders group instances and resolves member ids to names', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: ['u1'], memberCount: 1 },
    ]);
    renderGroups(org, false);

    await waitFor(() => expect(screen.getByTestId('org-group-card-sales')).toBeInTheDocument());
    expect(screen.getByTestId('org-group-card-sales')).toHaveTextContent('Alice');
    expect(screen.getByTestId(`org-group-unassign-sales-u1`)).toBeInTheDocument();
  });

  it('shows an empty state when no groups are provisioned', async () => {
    renderGroups(org, false);
    await waitFor(() => expect(screen.getByTestId('org-groups-empty')).toBeInTheDocument());
  });

  it('offers standard group creation with no staff grants and hides special type creation', async () => {
    renderGroups(org, false);
    fireEvent.click(await screen.findByTestId('org-groups-create-team'));
    await waitFor(() => expect(createStandardGroup).toHaveBeenCalledWith('org1', 'team'));
    expect(screen.queryByTestId('org-groups-create-sales')).not.toBeInTheDocument();
  });

  it('hides the admins editor when the viewer may not set admins', async () => {
    renderGroups(org, false);
    await waitFor(() => expect(screen.getByTestId('org-groups-section')).toBeInTheDocument());
    expect(screen.queryByTestId('org-admins-card')).not.toBeInTheDocument();
  });

  it('shows the admins editor when the viewer may set admins', async () => {
    renderGroups(org, true);
    await waitFor(() => expect(screen.getByTestId('org-admins-card')).toBeInTheDocument());
  });

  describe('official publishers card', () => {
    const enabledOrg = {
      ...org,
      officialPublishing: { enabled: true, verifiedAt: new Date('2026-12-01') },
    } as unknown as WithId<IOrganizationDocument>;

    it('is hidden while official publishing is off', async () => {
      renderGroups(org, true);
      await waitFor(() => expect(screen.getByTestId('org-admins-card')).toBeInTheDocument());
      expect(screen.queryByTestId('org-publishers-card')).not.toBeInTheDocument();
    });

    it('is hidden from a viewer who may not set admins', async () => {
      renderGroups(enabledOrg, false);
      await waitFor(() => expect(screen.getByTestId('org-groups-section')).toBeInTheDocument());
      expect(screen.queryByTestId('org-publishers-card')).not.toBeInTheDocument();
    });

    it('shows under the managers card when on and the viewer may set admins', async () => {
      renderGroups(enabledOrg, true);
      await waitFor(() => expect(screen.getByTestId('org-publishers-card')).toBeInTheDocument());
    });
  });

  it('unassigns a member through the API when the chip delete is clicked', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: ['u1'], memberCount: 1 },
    ]);
    renderGroups(org, false);

    const remove = await screen.findByTestId('org-group-unassign-sales-u1');
    fireEvent.click(remove);

    await waitFor(() => expect(unassignGroupMember).toHaveBeenCalledWith('org1', 'g1', 'u1'));
  });

  it('offers Undo after removing a member, which assigns them back', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: ['u1'], memberCount: 1 },
    ]);
    renderGroups(org, false);

    fireEvent.click(await screen.findByTestId('org-group-unassign-sales-u1'));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());

    const { message, options } = lastToast();
    expect(message).toBe('Removed Alice from Sales');
    expect(options?.action?.label).toBe('Undo');
    act(() => options!.action!.onClick());
    await waitFor(() => expect(assignGroupMember).toHaveBeenCalledWith('org1', 'g1', 'u1'));
  });

  it('offers no Undo for a stale member id the server would refuse to re-assign', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: ['gone'], memberCount: 1 },
    ]);
    renderGroups(org, false);

    fireEvent.click(await screen.findByTestId('org-group-unassign-sales-gone'));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(lastToast()).toEqual({ message: 'Removed Unknown member from Sales', options: undefined });
  });

  it('offers Undo after a rename, which restores the previous name without offering a redo', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: [], memberCount: 0 },
    ]);
    renderGroups(org, false);

    fireEvent.click(await screen.findByTestId('org-group-rename-btn-sales'));
    fireEvent.change(screen.getByLabelText('Rename group Sales'), { target: { value: 'Revenue' } });
    fireEvent.click(screen.getByTestId('org-group-rename-save-sales'));
    await waitFor(() => expect(renameOrganizationGroup).toHaveBeenCalledWith('org1', 'g1', 'Revenue'));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());

    const { options } = lastToast();
    act(() => options!.action!.onClick());
    await waitFor(() =>
      expect(renameOrganizationGroup).toHaveBeenLastCalledWith('org1', 'g1', 'Sales', { expectedName: 'Revenue' })
    );
    await waitFor(() => expect(lastToast()).toEqual({ message: 'Group name restored to "Sales"', options: undefined }));
  });

  it('refuses an older Undo after a later successful rename', async () => {
    let group = {
      id: 'g1',
      name: 'Sales',
      type: 'sales',
      organizationId: 'org1',
      memberIds: [] as string[],
      memberCount: 0,
    };
    fetchOrganizationGroups.mockImplementation(async () => [group]);
    renameOrganizationGroup.mockImplementation(
      async (_organizationId: string, groupId: string, name: string, options?: { expectedName?: string }) => {
        expect(groupId).toBe(group.id);
        if (options?.expectedName !== undefined && options.expectedName !== group.name)
          throw new Error('The group name changed; reload before undoing');
        group = { ...group, name };
        return group;
      }
    );
    renderGroups(org, false);
    fireEvent.click(await screen.findByTestId('org-group-rename-btn-sales'));
    fireEvent.change(screen.getByLabelText('Rename group Sales'), { target: { value: 'Revenue' } });
    fireEvent.click(screen.getByTestId('org-group-rename-save-sales'));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    const firstUndo = lastToast().options?.action;
    await waitFor(() => expect(screen.getByTestId('org-group-card-sales')).toHaveTextContent('Revenue'));
    fireEvent.click(screen.getByTestId('org-group-rename-btn-sales'));
    fireEvent.change(screen.getByLabelText('Rename group Revenue'), { target: { value: 'Growth' } });
    fireEvent.click(screen.getByTestId('org-group-rename-save-sales'));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(2));
    act(() => firstUndo!.onClick());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('The group name changed; reload before undoing'));
    expect(renameOrganizationGroup).toHaveBeenLastCalledWith('org1', 'g1', 'Sales', { expectedName: 'Revenue' });
    expect(group.name).toBe('Growth');
    expect(screen.getByTestId('org-group-card-sales')).toHaveTextContent('Growth');
    expect(toastSuccess).toHaveBeenCalledTimes(2);
  });

  it('takes the Undo expectation from the successful server response', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: [], memberCount: 0 },
    ]);
    renameOrganizationGroup.mockResolvedValueOnce({
      id: 'g1',
      name: 'Server Revenue',
      type: 'sales',
      organizationId: 'org1',
    });
    renderGroups(org, false);
    fireEvent.click(await screen.findByTestId('org-group-rename-btn-sales'));
    fireEvent.change(screen.getByLabelText('Rename group Sales'), { target: { value: 'Revenue' } });
    fireEvent.click(screen.getByTestId('org-group-rename-save-sales'));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    act(() => lastToast().options!.action!.onClick());
    await waitFor(() =>
      expect(renameOrganizationGroup).toHaveBeenLastCalledWith('org1', 'g1', 'Sales', {
        expectedName: 'Server Revenue',
      })
    );
  });

  // A failed groups fetch must NOT render the empty state - telling an org that already has groups
  // to go ask an administrator for group types is worse than saying nothing.
  it('distinguishes a failed fetch from an empty result', async () => {
    fetchOrganizationGroups.mockRejectedValue(new Error('boom'));
    renderGroups(org, false);

    await waitFor(() => expect(screen.getByTestId('org-groups-error')).toBeInTheDocument());
    expect(screen.queryByTestId('org-groups-empty')).not.toBeInTheDocument();
  });

  // react-query reports isError for a failed REFETCH while still holding the last good data. The
  // rendered roster must survive that, or a transient blip strands the operator mid-task.
  it('keeps the rendered list when a refetch fails', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: ['u1'], memberCount: 1 },
    ]);
    const { queryClient } = renderGroups(org, false);
    await screen.findByTestId('org-group-card-sales');

    fetchOrganizationGroups.mockRejectedValue(new Error('transient'));
    await queryClient.refetchQueries({ queryKey: ['organizations', 'org1', 'groups'] });
    // Confirm the refetch really ran and then let React commit the resulting state. Without this
    // flush the assertions below run before any re-render and would pass even if the component
    // dropped the list - i.e. the test would be vacuous.
    await waitFor(() => expect(fetchOrganizationGroups).toHaveBeenCalledTimes(2));
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId('org-group-card-sales')).toBeInTheDocument();
    expect(screen.queryByTestId('org-groups-error')).not.toBeInTheDocument();
  });

  // The billing owner is returned by the members hook but is never a users[] row, so the server
  // rejects assigning them. They must not be offered in either picker.
  it('excludes the billing owner from the assign and admins pickers', async () => {
    fetchOrganizationGroups.mockResolvedValue([
      { id: 'g1', name: 'Sales', type: 'sales', organizationId: 'org1', memberIds: [], memberCount: 0 },
    ]);
    renderGroups(org, true);

    const assign = await screen.findByTestId('org-group-assign-input-sales');
    const input = assign.querySelector('input')!;
    // ArrowDown, not click: MUI Joy's Autocomplete opens the listbox on keyboard interaction, and
    // jsdom does not produce the pointer sequence a click would need.
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));

    const options = screen.getAllByRole('option').map(o => o.textContent);
    // Alice/Bob are the positive control - without them an empty list would satisfy the negative
    // assertion vacuously.
    expect(options).toContain('Alice');
    expect(options).toContain('Bob');
    expect(options).not.toContain('Olivia Owner');
  });

  // A row that exists but confers no membership is not appointable server-side (#2005), so offering
  // it here would surface a save that 400s "not organization members with read access" about
  // someone the operator can see in the member list - an error they cannot act on.
  it('excludes a member whose ACL row confers no membership from the admins picker', async () => {
    const withPermissionlessRow = {
      ...org,
      users: [{ userId: 'u1', permissions: ['read'] }, { userId: 'u2' }],
    } as typeof org;
    renderGroups(withPermissionlessRow, true);

    const admins = await screen.findByTestId('org-admins-input');
    const input = admins.querySelector('input')!;
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));

    const options = screen.getAllByRole('option').map(o => o.textContent);
    // Alice is the positive control: without her, an empty listbox would satisfy the negative
    // assertion whether or not the filter keys off permissions at all.
    expect(options).toContain('Alice');
    expect(options).not.toContain('Bob');
  });

  // The eligibility filter governs the OPTIONS only. Resolving the chips through it too would hide
  // an admin appointed before the filter existed: they stay in the selection but render nothing, so
  // the next unrelated edit rebuilds the selection from the visible chips and the full-replace save
  // silently revokes them - the operator asked to add one admin and revoked another (#2005).
  it('still shows a sitting admin whose ACL row confers no membership', async () => {
    const withLegacyAdmin = {
      ...org,
      users: [{ userId: 'u1', permissions: ['read'] }, { userId: 'u2' }],
      adminUserIds: ['u2'],
    } as typeof org;
    renderGroups(withLegacyAdmin, true);

    const card = await screen.findByTestId('org-admins-card');
    // Bob's name can only reach this card as a chip; Alice is the negative control proving the card
    // renders the appointed set rather than the whole roster.
    await waitFor(() => expect(card).toHaveTextContent('Bob'));
    expect(card).not.toHaveTextContent('Alice');
  });

  // The admins roster must follow the persisted set. PUT /admins is a full replace, so a stale
  // local selection would silently de-appoint whoever was added elsewhere.
  it('resyncs the admins selection when the persisted set changes', async () => {
    const { rerender, wrapper } = renderGroups({ ...org, adminUserIds: ['u1'] } as typeof org, true);
    await waitFor(() => expect(screen.getByTestId('org-admins-card')).toHaveTextContent('Alice'));

    rerender(
      wrapper(<OrganizationGroups organization={{ ...org, adminUserIds: ['u2'] } as typeof org} canSetAdmins />)
    );

    await waitFor(() => expect(screen.getByTestId('org-admins-card')).toHaveTextContent('Bob'));
    expect(screen.getByTestId('org-admins-card')).not.toHaveTextContent('Alice');
  });

  const toggleManager = async (name: string) => {
    const input = (await screen.findByTestId('org-admins-input')).querySelector('input')!;
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const option = await waitFor(() => {
      const found = screen.getAllByRole('option').find(o => o.textContent === name);
      expect(found).toBeTruthy();
      return found!;
    });
    fireEvent.click(option);
  };

  describe('managers save bar', () => {
    it('counts an added manager, and Discard restores the saved set', async () => {
      renderGroups(org, true);
      expect(screen.queryByTestId('admin-save-bar')).toBeNull();

      await toggleManager('Alice');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('1 unsaved change'));

      fireEvent.click(screen.getByTestId('admin-save-discard-btn'));
      await waitFor(() => expect(screen.queryByTestId('admin-save-bar')).toBeNull());
      expect(screen.getByTestId('org-admins-card')).not.toHaveTextContent('Alice');
      expect(setOrganizationAdmins).not.toHaveBeenCalled();
    });

    it('counts a removed manager, and Discard restores the chip', async () => {
      renderGroups({ ...org, adminUserIds: ['u1'] } as typeof org, true);
      await waitFor(() => expect(screen.getByTestId('org-admins-card')).toHaveTextContent('Alice'));

      await toggleManager('Alice');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('1 unsaved change'));

      fireEvent.click(screen.getByTestId('admin-save-discard-btn'));
      await waitFor(() => expect(screen.queryByTestId('admin-save-bar')).toBeNull());
      expect(screen.getByTestId('org-admins-card')).toHaveTextContent('Alice');
    });

    it('Save sends the full staged manager list', async () => {
      renderGroups({ ...org, adminUserIds: ['u1'] } as typeof org, true);
      await waitFor(() => expect(screen.getByTestId('org-admins-card')).toHaveTextContent('Alice'));

      await toggleManager('Bob');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('1 unsaved change'));
      fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));

      await waitFor(() => expect(setOrganizationAdmins).toHaveBeenCalledWith('org1', ['u1', 'u2']));
    });
  });

  describe('one save bar for managers and publishers', () => {
    const publishingOrg = {
      ...org,
      officialPublishing: { enabled: true, verifiedAt: new Date('2026-12-01') },
      publisherUserIds: [],
    } as unknown as WithId<IOrganizationDocument>;

    const togglePublisher = async (name: string) => {
      const input = (await screen.findByTestId('org-publishers-input')).querySelector('input')!;
      fireEvent.focus(input);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      const option = await waitFor(() => {
        const found = screen.getAllByRole('option').find(o => o.textContent === name);
        expect(found).toBeTruthy();
        return found!;
      });
      fireEvent.click(option);
    };

    it('shows one bar counting both cards', async () => {
      renderGroups(publishingOrg, true);
      await toggleManager('Alice');
      await togglePublisher('Bob');

      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('2 unsaved changes'));
      expect(screen.getAllByTestId('admin-save-bar')).toHaveLength(1);
    });

    it('Save sends the managers first, then the publishers', async () => {
      const order: string[] = [];
      setOrganizationAdmins.mockImplementation(async () => void order.push('admins'));
      setOrganizationPublishers.mockImplementation(async () => {
        order.push('publishers');
        return [];
      });
      renderGroups(publishingOrg, true);
      await toggleManager('Alice');
      await togglePublisher('Bob');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('2 unsaved changes'));
      fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));

      await waitFor(() => expect(setOrganizationPublishers).toHaveBeenCalledWith('org1', ['u2']));
      expect(setOrganizationAdmins).toHaveBeenCalledWith('org1', ['u1']);
      expect(order).toEqual(['admins', 'publishers']);
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Publishers updated'));
    });

    it('Save with only a managers change does not call the publishers API', async () => {
      renderGroups(publishingOrg, true);
      await toggleManager('Alice');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('1 unsaved change'));
      fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));

      await waitFor(() => expect(setOrganizationAdmins).toHaveBeenCalledWith('org1', ['u1']));
      expect(setOrganizationPublishers).not.toHaveBeenCalled();
    });

    it('Discard resets both cards', async () => {
      renderGroups(publishingOrg, true);
      await toggleManager('Alice');
      await togglePublisher('Bob');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('2 unsaved changes'));

      fireEvent.click(screen.getByTestId('admin-save-discard-btn'));
      await waitFor(() => expect(screen.queryByTestId('admin-save-bar')).toBeNull());
      expect(screen.getByTestId('org-admins-card')).not.toHaveTextContent('Alice');
      expect(screen.getByTestId('org-publishers-card')).not.toHaveTextContent('Bob');
    });

    it('keeps the unsaved publishers and toasts when that save fails, after saving the managers', async () => {
      setOrganizationPublishers.mockRejectedValue(new Error('boom'));
      renderGroups(publishingOrg, true);
      await toggleManager('Alice');
      await togglePublisher('Bob');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('2 unsaved changes'));
      fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));

      await waitFor(() => expect(toastError).toHaveBeenCalledWith("Couldn't update publishers. Try again."));
      expect(setOrganizationAdmins).toHaveBeenCalledWith('org1', ['u1']);
      expect(screen.getByTestId('org-publishers-card')).toHaveTextContent('Bob');
    });

    it('keeps the unsaved managers and still saves the publishers when the managers save fails', async () => {
      setOrganizationAdmins.mockRejectedValue(new Error('nope'));
      renderGroups(publishingOrg, true);
      await toggleManager('Alice');
      await togglePublisher('Bob');
      await waitFor(() => expect(screen.getByTestId('admin-save-bar')).toHaveTextContent('2 unsaved changes'));
      fireEvent.click(screen.getByTestId('admin-save-confirm-btn'));

      await waitFor(() => expect(toastError).toHaveBeenCalledWith('nope'));
      await waitFor(() => expect(setOrganizationPublishers).toHaveBeenCalledWith('org1', ['u2']));
      expect(screen.getByTestId('org-admins-card')).toHaveTextContent('Alice');
    });
  });
});
