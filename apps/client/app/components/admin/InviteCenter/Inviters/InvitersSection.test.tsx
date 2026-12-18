import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import InvitersSection from './InvitersSection';

const mocks = vi.hoisted(() => ({
  rows: [] as unknown[],
  assign: vi.fn(),
  update: vi.fn(),
  revoke: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@client/app/hooks/data/delegatedInvites', () => ({
  useAdminInviterAssignments: () => ({ data: mocks.rows, isPending: false, error: null, refetch: vi.fn() }),
  useAssignInviterPackage: () => ({ mutateAsync: mocks.assign, isPending: false }),
  useUpdateInviterAssignment: () => ({ mutateAsync: mocks.update, isPending: false }),
  useRevokeInviterAssignment: () => ({ mutateAsync: mocks.revoke, isPending: false }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: mocks.toastError } }));
vi.mock('../../shared/UserSelector', () => ({
  default: ({ onChange }: { onChange: (id: string | null) => void }) => (
    <button data-testid="user-selector-autocomplete" onClick={() => onChange('u2')} />
  ),
}));
vi.mock('../shared/GrantPackageSelect', () => ({
  default: ({
    onChange,
    testId,
    required,
  }: {
    onChange: (id: string | null) => void;
    testId: string;
    required?: boolean;
  }) => <button data-testid={testId} data-required={required ? 'true' : undefined} onClick={() => onChange('pk1')} />,
  useSelectedGrantPackage: () => ({ inviterDefaultPendingCap: 5 }),
}));

const row = {
  id: 'a1',
  userId: 'u1',
  grantPackageId: 'pk1',
  pendingCap: 5,
  pendingCount: 2,
  redeemedCount: 3,
  packageName: 'Partner prospect',
  user: { id: 'u1', email: 'sam@example.com', name: 'Sam' },
};

const pickReason = (dialogId: string) => fireEvent.click(screen.getByTestId(`${dialogId}-reason-input-preset-0`));

describe('InvitersSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows = [row];
  });

  it('shows user, package, pending of cap and redeemed count', () => {
    render(<InvitersSection />);
    const tableRow = screen.getByTestId('inviters-row-a1');
    expect(tableRow).toHaveTextContent('Sam');
    expect(tableRow).toHaveTextContent('Partner prospect');
    expect(tableRow).toHaveTextContent('2 / 5');
    expect(tableRow).toHaveTextContent('3');
  });

  it('raises the cap with a reason', async () => {
    mocks.update.mockResolvedValue({});
    render(<InvitersSection />);
    fireEvent.click(screen.getByTestId('inviters-raise-cap-btn-a1'));
    fireEvent.change(screen.getByTestId('inviters-raise-cap-input'), { target: { value: '9' } });
    pickReason('inviters-raise-cap-dialog');
    fireEvent.click(screen.getByTestId('inviters-raise-cap-dialog-confirm-btn'));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({ id: 'a1', pendingCap: 9, reason: expect.any(String) })
    );
  });

  it('keeps the raise button blocked while the cap is unchanged', () => {
    render(<InvitersSection />);
    fireEvent.click(screen.getByTestId('inviters-raise-cap-btn-a1'));
    pickReason('inviters-raise-cap-dialog');
    expect(screen.getByTestId('inviters-raise-cap-dialog-confirm-btn')).toBeDisabled();
  });

  it('revokes after confirmation', async () => {
    mocks.revoke.mockResolvedValue({});
    render(<InvitersSection />);
    fireEvent.click(screen.getByTestId('inviters-revoke-btn-a1'));
    fireEvent.click(screen.getByTestId('inviters-revoke-dialog-confirm-btn'));
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith('a1'));
  });

  it('shows the revoke error in the dialog', async () => {
    mocks.revoke.mockRejectedValue(new Error('Assignment not found'));
    render(<InvitersSection />);
    fireEvent.click(screen.getByTestId('inviters-revoke-btn-a1'));
    fireEvent.click(screen.getByTestId('inviters-revoke-dialog-confirm-btn'));
    expect(await screen.findByTestId('inviters-revoke-error')).toHaveTextContent('Assignment not found');
  });

  it('assigns a package to the picked user with an optional cap', async () => {
    mocks.assign.mockResolvedValue({});
    render(<InvitersSection />);
    expect(screen.getByTestId('inviters-assign-btn')).toBeDisabled();
    fireEvent.click(screen.getByTestId('user-selector-autocomplete'));
    expect(screen.getByTestId('inviters-assign-package-select')).toHaveAttribute('data-required', 'true');
    fireEvent.click(screen.getByTestId('inviters-assign-package-select'));
    fireEvent.change(screen.getByTestId('inviters-assign-cap-input'), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('inviters-assign-btn'));
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledWith({ userId: 'u2', grantPackageId: 'pk1', pendingCap: 7 })
    );
  });

  it('omits the cap when the field is empty', async () => {
    mocks.assign.mockResolvedValue({});
    render(<InvitersSection />);
    fireEvent.click(screen.getByTestId('user-selector-autocomplete'));
    fireEvent.click(screen.getByTestId('inviters-assign-package-select'));
    fireEvent.click(screen.getByTestId('inviters-assign-btn'));
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith({ userId: 'u2', grantPackageId: 'pk1' }));
  });
});
