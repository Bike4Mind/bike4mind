import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MAX_DELEGATED_ADMIN_SEND } from '@bike4mind/common';
import DelegatedBulkSend from './DelegatedBulkSend';

const mocks = vi.hoisted(() => ({ send: vi.fn(), toastError: vi.fn() }));

vi.mock('@client/app/hooks/data/delegatedInvites', () => ({
  useAdminSendDelegatedInvites: () => ({ mutateAsync: mocks.send, isPending: false }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: mocks.toastError } }));
vi.mock('../../shared/UserSelector', () => ({
  default: ({ onChange }: { onChange: (id: string | null) => void }) => (
    <button data-testid="user-selector-autocomplete" onClick={() => onChange('u9')} />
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
  useSelectedGrantPackage: () => undefined,
}));
vi.mock('../shared/CopyButton', () => ({
  default: ({ text }: { text: string }) => <span data-testid="copy-code">{text}</span>,
}));

const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const send = () => fireEvent.click(screen.getByTestId('bulk-invite-send-invites-btn'));

describe('DelegatedBulkSend', () => {
  beforeEach(() => vi.clearAllMocks());

  it('needs a package and at least one valid address', () => {
    render(<DelegatedBulkSend />);
    expect(screen.getByTestId('bulk-invite-send-package-select')).toHaveAttribute('data-required', 'true');
    expect(screen.getByTestId('bulk-invite-send-invites-btn')).toBeDisabled();
    fireEvent.click(screen.getByTestId('bulk-invite-send-package-select'));
    expect(screen.getByTestId('bulk-invite-send-invites-btn')).toBeDisabled();
    type('bulk-invite-send-emails-input', 'a@example.com, not-an-email');
    expect(screen.getByTestId('bulk-invite-send-email-count')).toHaveTextContent('1 valid address');
    expect(screen.getByTestId('bulk-invite-send-invites-btn')).toBeEnabled();
  });

  it('names the first missing piece while Send is blocked', () => {
    render(<DelegatedBulkSend />);
    const hint = () => screen.queryByTestId('bulk-invite-send-blocked-hint');
    expect(hint()).toHaveTextContent('Choose a package');
    expect(screen.getByTestId('bulk-invite-send-invites-btn')).toHaveAttribute('aria-describedby', hint()?.id);
    fireEvent.click(screen.getByTestId('bulk-invite-send-package-select'));
    expect(hint()).toHaveTextContent('Add at least one address');
    type('bulk-invite-send-emails-input', 'a@example.com');
    type('bulk-invite-send-landing-input', 'nope');
    expect(hint()).toHaveTextContent('Fix the landing path');
    type('bulk-invite-send-landing-input', '/ok');
    expect(hint()).not.toBeInTheDocument();
    const many = Array.from({ length: MAX_DELEGATED_ADMIN_SEND + 1 }, (_, i) => `u${i}@example.com`).join(' ');
    type('bulk-invite-send-emails-input', many);
    expect(hint()).toHaveTextContent(
      `Too many addresses: ${MAX_DELEGATED_ADMIN_SEND + 1} entered, the limit is ${MAX_DELEGATED_ADMIN_SEND}`
    );
  });

  it('sends with on-behalf-of and landing, then lists each outcome', async () => {
    mocks.send.mockResolvedValue({
      results: [
        { email: 'a@example.com', outcome: 'sent', code: 'CODE-1' },
        { email: 'b@example.com', outcome: 'has_account' },
        { email: 'c@example.com', outcome: 'cap_reached' },
      ],
    });
    render(<DelegatedBulkSend />);
    fireEvent.click(screen.getByTestId('bulk-invite-send-package-select'));
    fireEvent.click(screen.getByTestId('user-selector-autocomplete'));
    type('bulk-invite-send-landing-input', '/welcome');
    type('bulk-invite-send-emails-input', 'a@example.com b@example.com c@example.com');
    send();
    await waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith({
        grantPackageId: 'pk1',
        emails: ['a@example.com', 'b@example.com', 'c@example.com'],
        onBehalfOfUserId: 'u9',
        landingPath: '/welcome',
      })
    );
    expect(await screen.findByTestId('bulk-invite-send-result-0')).toHaveTextContent('Invite sent');
    expect(screen.getByTestId('bulk-invite-send-result-0')).toHaveTextContent('CODE-1');
    expect(screen.getByTestId('bulk-invite-send-result-1')).toHaveAttribute('data-outcome', 'has_account');
    expect(screen.getByTestId('bulk-invite-send-result-2')).toHaveTextContent('Not sent: no free slots');
    expect(screen.getByTestId('bulk-invite-send-invites-btn')).toBeDisabled();
    expect(screen.queryByTestId('bulk-invite-send-blocked-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('bulk-invite-send-invites-btn')).not.toHaveAttribute('aria-describedby');
  });

  it('omits optional fields when empty', async () => {
    mocks.send.mockResolvedValue({ results: [] });
    render(<DelegatedBulkSend />);
    fireEvent.click(screen.getByTestId('bulk-invite-send-package-select'));
    type('bulk-invite-send-emails-input', 'a@example.com');
    send();
    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith({ grantPackageId: 'pk1', emails: ['a@example.com'] }));
  });

  it('blocks an invalid landing path', () => {
    render(<DelegatedBulkSend />);
    fireEvent.click(screen.getByTestId('bulk-invite-send-package-select'));
    type('bulk-invite-send-emails-input', 'a@example.com');
    type('bulk-invite-send-landing-input', '//evil.example');
    expect(screen.getByTestId('bulk-invite-send-invites-btn')).toBeDisabled();
  });

  it('shows the server message when the send fails', async () => {
    mocks.send.mockRejectedValue(new Error('User does not hold this package'));
    render(<DelegatedBulkSend />);
    fireEvent.click(screen.getByTestId('bulk-invite-send-package-select'));
    type('bulk-invite-send-emails-input', 'a@example.com');
    send();
    expect(await screen.findByTestId('bulk-invite-send-error')).toHaveTextContent('User does not hold this package');
  });
});
