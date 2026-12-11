import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import GrantPackageSelect from './GrantPackageSelect';

vi.mock('@client/app/utils/grantPackageAPICalls', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/utils/grantPackageAPICalls')>()),
  fetchGrantPackages: async () => ({
    data: [
      {
        id: 'pk1',
        name: 'Active one',
        active: true,
        credits: 10,
        totalCap: null,
        dailyCap: null,
        redeemedTotal: 0,
        capHits: 0,
        entitlements: ['a:pro'],
        tags: [],
        storageMb: 256,
        landingPath: '/hi',
      },
      {
        id: 'pk2',
        name: 'Retired',
        active: false,
        credits: 5,
        totalCap: null,
        dailyCap: null,
        redeemedTotal: 0,
        capHits: 0,
        entitlements: ['b:pro'],
        tags: [],
      },
    ],
    meta: { totalPages: 1 },
  }),
}));

const renderSelect = (props: Partial<React.ComponentProps<typeof GrantPackageSelect>> = {}) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <GrantPackageSelect value={null} onChange={vi.fn()} testId="sel" {...props} />
    </QueryClientProvider>
  );

describe('GrantPackageSelect', () => {
  it('offers None and its placeholder when not required, and shows nothing extra unselected', async () => {
    renderSelect();
    fireEvent.click(screen.getByTestId('sel'));
    expect(await screen.findByTestId('sel-option-pk1')).toBeInTheDocument();
    expect(screen.getAllByText('None')).toHaveLength(2);
    expect(screen.queryByTestId('sel-selected-grants')).not.toBeInTheDocument();
  });

  it('drops None and asks for a choice when required', async () => {
    renderSelect({ required: true });
    expect(await screen.findByText('Choose a package')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('sel'));
    await screen.findByTestId('sel-option-pk1');
    expect(screen.queryByText('None')).not.toBeInTheDocument();
  });

  it('renders the selected package grants under the select', async () => {
    renderSelect({ value: 'pk1' });
    expect(await screen.findByTestId('sel-selected-grants-storage')).toHaveTextContent('256 MB storage');
    expect(screen.getByTestId('sel-selected-grants-landing')).toHaveTextContent('lands on /hi');
  });

  it('still resolves an inactive selected package', async () => {
    renderSelect({ value: 'pk2' });
    expect(await screen.findByTestId('sel-selected-grants-entitlement-b:pro')).toBeInTheDocument();
  });
});
