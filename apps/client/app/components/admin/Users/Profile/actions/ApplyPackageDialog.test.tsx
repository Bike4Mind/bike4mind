import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import { ApplyPackageDialog } from './ApplyPackageDialog';
import { ProfileTestWrapper, buildProfile } from '../profileTestUtils';

const mocks = vi.hoisted(() => ({ mutateAsync: vi.fn(), toastSuccess: vi.fn() }));

vi.mock('@client/app/hooks/data/delegatedInvites', () => ({
  useApplyPackageToExistingUser: () => ({ mutateAsync: mocks.mutateAsync, isPending: false }),
}));
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock('@client/app/utils/grantPackageAPICalls', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/utils/grantPackageAPICalls')>()),
  fetchGrantPackages: async () => ({
    data: [
      {
        id: 'pk1',
        name: 'Partner prospect',
        active: true,
        credits: 100,
        totalCap: null,
        dailyCap: 10,
        redeemedTotal: 0,
        entitlements: ['partner:pro'],
        tags: ['spring-cohort'],
        storageMb: 2048,
        landingPath: '/welcome',
      },
    ],
    meta: { totalPages: 1 },
  }),
}));

const user = buildProfile();

const setup = () => {
  const onClose = vi.fn();
  render(<ApplyPackageDialog user={user} onClose={onClose} />, { wrapper: ProfileTestWrapper });
  return { onClose };
};

const pickPackage = async () => {
  fireEvent.click(screen.getByTestId('apply-package-select'));
  fireEvent.click(await screen.findByTestId('apply-package-select-option-pk1'));
};
const pickReason = () => fireEvent.click(screen.getByTestId('apply-package-dialog-reason-input-preset-0'));
const confirm = () => screen.getByTestId('apply-package-dialog-confirm-btn');

describe('ApplyPackageDialog', () => {
  beforeEach(() => vi.clearAllMocks());

  it('blocks the commit until a package and a reason are chosen', async () => {
    setup();
    expect(confirm()).toBeDisabled();
    await pickPackage();
    expect(confirm()).toBeDisabled();
    pickReason();
    expect(confirm()).toBeEnabled();
  });

  it('requires a package: no None option, and the select is marked required', async () => {
    setup();
    const select = screen.getByTestId('apply-package-select');
    expect(select).toHaveAttribute('aria-required', 'true');
    expect(await screen.findByText('Choose a package')).toBeInTheDocument();
    fireEvent.click(select);
    expect(await screen.findByTestId('apply-package-select-option-pk1')).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'None' })).not.toBeInTheDocument();
  });

  it('shows what the picked package grants, in the picker and below it', async () => {
    setup();
    fireEvent.click(screen.getByTestId('apply-package-select'));
    expect(await screen.findByTestId('apply-package-select-grants-pk1')).toHaveTextContent(
      'Grants entitlements: partner:pro; tags: spring-cohort; storage: 2,048 MB; landing: /welcome'
    );
    fireEvent.click(screen.getByTestId('apply-package-select-option-pk1'));
    expect(
      await screen.findByTestId('apply-package-select-selected-grants-entitlement-partner:pro')
    ).toBeInTheDocument();
    expect(screen.getByTestId('apply-package-select-selected-grants-tag-spring-cohort')).toBeInTheDocument();
    expect(screen.getByTestId('apply-package-select-selected-grants-storage')).toHaveTextContent('2,048 MB storage');
    expect(screen.getByTestId('apply-package-select-selected-grants-landing')).toHaveTextContent('lands on /welcome');
  });

  it('posts the package with the composed reason, then closes', async () => {
    mocks.mutateAsync.mockResolvedValue({ applied: true, credits: 100, tags: [], storageLimitMb: 0 });
    const { onClose } = setup();
    await pickPackage();
    pickReason();
    fireEvent.click(confirm());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.mutateAsync).toHaveBeenCalledWith({
      userId: user.id,
      grantPackageId: 'pk1',
      reason: expect.any(String),
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Package applied: 100 credits granted');
  });

  it('shows the 409 needs-approval message in the dialog and stays open', async () => {
    const message = 'These credits need approval. Use the standard credit grant flow for this user instead.';
    mocks.mutateAsync.mockRejectedValue(
      new AxiosError('Request failed with status code 409', 'ERR_BAD_REQUEST', undefined, undefined, {
        status: 409,
        data: { message },
      } as AxiosResponse)
    );
    const { onClose } = setup();
    await pickPackage();
    pickReason();
    fireEvent.click(confirm());
    expect(await screen.findByTestId('apply-package-error')).toHaveTextContent(message);
    expect(onClose).not.toHaveBeenCalled();
  });
});
