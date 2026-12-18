import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import BulkInviteTab from './BulkInviteTab';

vi.mock('./DelegatedBulkSend', () => {
  const StubSend = () => {
    const [text, setText] = useState('');
    return <input data-testid="stub-send-input" value={text} onChange={e => setText(e.target.value)} />;
  };
  return { default: StubSend };
});
vi.mock('../shared/GrantPackageSelect', () => ({
  default: () => null,
  useSelectedGrantPackage: () => undefined,
}));

const renderTab = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BulkInviteTab />
    </QueryClientProvider>
  );

describe('BulkInviteTab mode switch', () => {
  it('keeps draft rows in create mode across a round trip', () => {
    renderTab();
    fireEvent.change(screen.getAllByPlaceholderText('email@example.com')[0], { target: { value: 'a@example.com' } });
    fireEvent.click(screen.getByTestId('bulk-invite-mode-send'));
    fireEvent.click(screen.getByTestId('bulk-invite-mode-create'));
    expect(screen.getAllByPlaceholderText('email@example.com')[0]).toHaveValue('a@example.com');
  });

  it('keeps send-mode state across a round trip', () => {
    renderTab();
    fireEvent.click(screen.getByTestId('bulk-invite-mode-send'));
    fireEvent.change(screen.getByTestId('stub-send-input'), { target: { value: 'kept' } });
    fireEvent.click(screen.getByTestId('bulk-invite-mode-create'));
    fireEvent.click(screen.getByTestId('bulk-invite-mode-send'));
    expect(screen.getByTestId('stub-send-input')).toHaveValue('kept');
  });
});
