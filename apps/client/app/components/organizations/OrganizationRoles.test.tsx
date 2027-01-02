import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import {
  ORG_CUSTOM_ROLE_LIMIT,
  ORG_PERMISSIONS,
  ORG_ROLES,
  type IOrganizationDocument,
  type OrgRolesView,
} from '@bike4mind/common';
import i18next from 'i18next';
import en from '@client/app/locales/en.json';
import { getThemeConfig } from '@client/app/utils/themes';
import OrganizationRoles from './OrganizationRoles';
import { BUILT_IN_ROLE_ROWS, ORG_PERMISSION_OPTIONS } from './orgRolesModel';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
const toastSuccess = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ id: 'owner' }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api }));
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: viewer.id } }) }));
const i18n = vi.hoisted(() => ({ t: (key: string): string => key }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: i18n.t }) }));
const i18nInstance = i18next.createInstance();
void i18nInstance.init({ lng: 'en', resources: { en: { translation: en } }, initAsync: false });
i18n.t = i18nInstance.t.bind(i18nInstance) as (key: string) => string;

const appTheme = extendTheme({ ...getThemeConfig() });

const lead = {
  id: 'lead',
  name: 'Lead',
  description: 'Runs the team.',
  permissions: ['manageRoles', 'viewUsage'],
  memberUserIds: ['lee'],
};
const organization = {
  id: 'org1',
  userId: 'owner',
  personal: false,
  users: [{ userId: 'lee' }],
  customRoles: [lead],
} as unknown as IOrganizationDocument;

type CustomRow = OrgRolesView['customRoles'][number];
const auditor: CustomRow = {
  id: 'auditor',
  name: 'Auditor',
  description: 'Reads the log.',
  permissions: ['viewAudit'],
  memberCount: 0,
};
const heldRole: CustomRow = {
  id: 'analyst',
  name: 'Analyst',
  description: '',
  permissions: ['viewUsage'],
  memberCount: 3,
};
const view = (customRoles: CustomRow[]): OrgRolesView => ({
  builtInCounts: { owner: 1, coOwner: 0, manager: 2, billingManager: 0, member: 5 },
  customRoles,
});

/** A write that the next read reflects too, since saving refetches the list. */
const saves = (method: 'post' | 'patch' | 'delete', customRoles: CustomRow[]) =>
  api[method].mockImplementation(async () => {
    api.get.mockResolvedValue({ data: view(customRoles) });
    return { data: view(customRoles) };
  });

const Wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);
const renderRoles = async (customRoles: CustomRow[] = [auditor, heldRole]) => {
  api.get.mockResolvedValue({ data: view(customRoles) });
  // One client for the whole test: Wrapper would build a new one on rerender.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <OrganizationRoles organization={organization} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  await screen.findByTestId('org-roles-built-in');
};

const openAction = async (role: string, action: string) => {
  fireEvent.click(screen.getByTestId(`org-role-row-${role}-menu-btn`));
  fireEvent.click(await screen.findByTestId(`org-role-row-${role}-${action}`));
};
const actionsOf = async (role: string) => {
  fireEvent.click(screen.getByTestId(`org-role-row-${role}-menu-btn`));
  return (await screen.findAllByRole('menuitem')).map(item => item.textContent);
};
const field = (testId: string) => screen.getByTestId<HTMLInputElement>(testId);
const box = (permission: string) => field(`org-role-permission-${permission}`);
const checked = () => ORG_PERMISSION_OPTIONS.map(({ id }) => id).filter(id => box(id).checked);
const saveButton = () => screen.getByTestId<HTMLButtonElement>('org-role-form-save-btn');
const typeName = (value: string) => fireEvent.change(field('org-role-name-input'), { target: { value } });
const hint = () => screen.queryByTestId('org-role-form-hint')?.textContent;

beforeEach(() => {
  viewer.id = 'owner';
  vi.clearAllMocks();
});

describe('OrganizationRoles', () => {
  it('has a row for every built-in role and a checkbox for every permission', () => {
    expect(BUILT_IN_ROLE_ROWS.map(({ role }) => role)).toEqual([...ORG_ROLES]);
    expect(ORG_PERMISSION_OPTIONS.map(({ id }) => id).sort()).toEqual([...ORG_PERMISSIONS].sort());
  });

  it('lists built-in and custom roles with how many people hold each', async () => {
    await renderRoles();
    expect(screen.getByTestId('org-role-row-owner-count').textContent).toBe('1 person');
    expect(screen.getByTestId('org-role-row-manager-count').textContent).toBe('2 people');
    expect(screen.getByTestId('org-role-row-analyst-count').textContent).toBe('3 people');
    expect(screen.queryByTestId('org-role-row-owner-menu-btn')).toBeNull();
    expect(screen.queryByTestId('org-role-row-member-menu-btn')).toBeNull();
    expect(await actionsOf('manager')).toEqual(['View', 'Duplicate']);
  });

  it('lists custom roles by name', async () => {
    await renderRoles([auditor, heldRole]);
    const rows = within(screen.getByTestId('org-roles-custom')).getAllByRole('listitem');
    expect(rows.map(row => row.dataset.testid)).toEqual(['org-role-row-analyst', 'org-role-row-auditor']);
  });

  it('shows the empty state', async () => {
    await renderRoles([]);
    expect(screen.getByTestId('org-roles-empty').textContent).toBe(
      'No custom roles yet. Create one, or duplicate a built-in role and change it.'
    );
  });

  it('shows a load error and recovers on Try again', async () => {
    api.get.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ data: view([]) });
    render(<OrganizationRoles organization={organization} />, { wrapper: Wrapper });
    expect((await screen.findByTestId('org-roles-error')).textContent).toContain("Couldn't load roles.");
    expect(field('org-role-create-btn').disabled).toBe(true);
    fireEvent.click(screen.getByTestId('org-roles-retry-btn'));
    expect(await screen.findByTestId('org-roles-empty')).toBeTruthy();
  });

  it('stops creating and duplicating at the limit', async () => {
    await renderRoles(
      Array.from({ length: ORG_CUSTOM_ROLE_LIMIT }, (_, i) => ({ ...auditor, id: `r${i}`, name: `Role ${i}` }))
    );
    expect(field('org-role-create-btn').disabled).toBe(true);
    expect(screen.getByTestId('org-roles-limit').textContent).toBe(
      'This team has 20 custom roles, the most allowed. Delete one to add another.'
    );
    expect(await actionsOf('r0')).toEqual(['Edit', 'Delete']);
  });

  describe('creating', () => {
    it('says what is missing, then creates the role', async () => {
      await renderRoles([]);
      saves('post', [auditor]);
      fireEvent.click(screen.getByTestId('org-role-create-btn'));
      expect(document.activeElement).toBe(field('org-role-name-input'));
      expect(hint()).toBe('Name the role.');
      typeName('  Auditor ');
      expect(hint()).toBe('Pick at least one permission.');
      expect(saveButton().disabled).toBe(true);
      fireEvent.click(box('viewAudit'));
      expect(hint()).toBeUndefined();
      fireEvent.click(saveButton());

      await screen.findByTestId('org-role-row-auditor');
      expect(api.post).toHaveBeenCalledWith('/api/organizations/org1/roles', {
        name: 'Auditor',
        description: '',
        permissions: ['viewAudit'],
      });
      expect(toastSuccess).toHaveBeenCalledWith('Role created.');
      expect(screen.queryByTestId('org-role-form-dialog')).toBeNull();
    });

    it('fills the form from the role it starts from', async () => {
      await renderRoles([]);
      fireEvent.click(screen.getByTestId('org-role-create-btn'));
      expect(screen.getByTestId('org-role-start-blank').getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(screen.getByTestId('org-role-start-billingManager'));
      expect(screen.getByTestId('org-role-start-billingManager').getAttribute('aria-pressed')).toBe('true');
      expect(field('org-role-name-input').value).toBe('Copy of Billing manager');
      expect(checked()).toEqual(['manageBilling', 'viewUsage']);
      fireEvent.click(screen.getByTestId('org-role-start-blank'));
      expect(field('org-role-name-input').value).toBe('');
      expect(checked()).toEqual([]);
    });

    it.each(['auditor', 'MANAGER'])('refuses the taken name %s', async name => {
      await renderRoles();
      fireEvent.click(screen.getByTestId('org-role-create-btn'));
      fireEvent.click(box('viewUsage'));
      typeName(name);
      expect(screen.getByTestId('org-role-name-taken').textContent).toBe(
        'This team already has a role with that name.'
      );
      expect(saveButton().disabled).toBe(true);
    });

    it('shows a refused save inside the dialog and keeps what was typed', async () => {
      await renderRoles([]);
      api.post.mockRejectedValue(new Error('Server says no'));
      fireEvent.click(screen.getByTestId('org-role-create-btn'));
      typeName('Ops');
      fireEvent.click(box('viewUsage'));
      fireEvent.click(saveButton());
      expect((await screen.findByTestId('org-role-form-error')).textContent).toBe('Server says no');
      expect(field('org-role-name-input').value).toBe('Ops');
      expect(checked()).toEqual(['viewUsage']);
    });

    it('locks the dialog while saving', async () => {
      await renderRoles([]);
      let finish: (value: { data: OrgRolesView }) => void = () => undefined;
      api.post.mockReturnValue(new Promise(resolve => (finish = resolve)));
      fireEvent.click(screen.getByTestId('org-role-create-btn'));
      typeName('Ops');
      fireEvent.click(box('viewUsage'));
      fireEvent.click(saveButton());
      await waitFor(() => expect(field('org-role-name-input').disabled).toBe(true));
      fireEvent.keyDown(field('org-role-name-input'), { key: 'Escape' });
      expect(screen.getByTestId('org-role-form-dialog')).toBeTruthy();
      await act(async () => finish({ data: view([]) }));
      await waitFor(() => expect(screen.queryByTestId('org-role-form-dialog')).toBeNull());
    });
  });

  it('duplicates a custom role', async () => {
    await renderRoles();
    await openAction('auditor', 'duplicate');
    expect(field('org-role-name-input').value).toBe('Copy of Auditor');
    expect(field('org-role-description-input').value).toBe('Reads the log.');
    expect(checked()).toEqual(['viewAudit']);
  });

  it('views a built-in role read-only', async () => {
    await renderRoles();
    await openAction('manager', 'view');
    expect(field('org-role-name-input').readOnly).toBe(true);
    expect(ORG_PERMISSION_OPTIONS.every(({ id }) => box(id).disabled)).toBe(true);
    expect(screen.queryByTestId('org-role-form-save-btn')).toBeNull();
    expect(screen.getByTestId('org-role-form-cancel-btn').textContent).toBe('Close');
  });

  describe('editing', () => {
    it('saves only what changed, without a review when permissions stay the same', async () => {
      await renderRoles();
      saves('patch', []);
      await openAction('analyst', 'edit');
      expect(hint()).toBe('Change something to save.');
      typeName('Insights');
      expect(saveButton().textContent).toBe('Save changes');
      fireEvent.click(saveButton());
      await waitFor(() =>
        expect(api.patch).toHaveBeenCalledWith('/api/organizations/org1/roles/analyst', { name: 'Insights' })
      );
    });

    it('reviews a permission change that affects people', async () => {
      await renderRoles();
      saves('patch', []);
      await openAction('analyst', 'edit');
      fireEvent.click(box('viewUsage'));
      fireEvent.click(box('viewAudit'));
      expect(saveButton().textContent).toBe('Review changes');
      fireEvent.click(saveButton());
      const review = screen.getByTestId('org-role-review-dialog');
      expect(review.textContent).toContain('This changes access for 3 people right away.');
      expect(screen.getByTestId('org-role-review-added').textContent).toBe('Added: View audit log');
      expect(screen.getByTestId('org-role-review-removed').textContent).toBe('Removed: View usage');
      expect(api.patch).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('org-role-review-back-btn'));
      expect(checked()).toEqual(['viewAudit']);
      fireEvent.click(saveButton());
      fireEvent.click(screen.getByTestId('org-role-review-save-btn'));
      await waitFor(() =>
        expect(api.patch).toHaveBeenCalledWith('/api/organizations/org1/roles/analyst', { permissions: ['viewAudit'] })
      );
      expect(toastSuccess).toHaveBeenCalledWith('Role updated.');
    });
  });

  describe('for someone who lacks permissions', () => {
    beforeEach(() => {
      viewer.id = 'lee';
    });

    it('disables the boxes they cannot give out and says why', async () => {
      await renderRoles();
      fireEvent.click(screen.getByTestId('org-role-create-btn'));
      expect(box('viewUsage').disabled).toBe(false);
      expect(box('viewAudit').disabled).toBe(true);
      await userEvent.hover(box('viewAudit').closest('div') as HTMLElement);
      expect((await screen.findByRole('tooltip')).textContent).toBe("You can't give out a permission you don't have.");
    });

    it('leaves out permissions they lack when starting from a role', async () => {
      await renderRoles();
      await openAction('manager', 'duplicate');
      expect(checked()).toEqual(['viewUsage']);
    });

    it('offers only View and Duplicate on a role with a permission they lack', async () => {
      await renderRoles();
      expect(await actionsOf('auditor')).toEqual(['View', 'Duplicate']);
    });
  });

  describe('deleting', () => {
    it('deletes a role nobody holds', async () => {
      await renderRoles();
      saves('delete', [heldRole]);
      await openAction('auditor', 'delete');
      const dialog = screen.getByTestId('org-role-delete-dialog');
      expect(dialog.textContent).toContain('Delete Auditor? Nobody holds it, so no one loses access.');
      fireEvent.click(within(dialog).getByTestId('org-role-delete-confirm-btn'));
      await waitFor(() => expect(screen.queryByTestId('org-role-row-auditor')).toBeNull());
      expect(api.delete).toHaveBeenCalledWith('/api/organizations/org1/roles/auditor');
      expect(toastSuccess).toHaveBeenCalledWith('Role deleted.');
    });

    it('does not offer to delete a role someone holds', async () => {
      await renderRoles();
      await openAction('analyst', 'delete');
      expect(screen.getByTestId('org-role-delete-dialog').textContent).toContain(
        'Analyst is held by 3 people. Give them another role before deleting it.'
      );
      expect(field('org-role-delete-confirm-btn').disabled).toBe(true);
    });
  });

  it('returns focus to the row menu when a dialog closes', async () => {
    await renderRoles();
    await openAction('auditor', 'edit');
    fireEvent.click(screen.getByTestId('org-role-form-cancel-btn'));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('org-role-row-auditor-menu-btn')));
  });
});
