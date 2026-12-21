import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ useAudienceCensus: vi.fn() }));
vi.mock('@client/app/hooks/data/emailMarketing', () => ({ useAudienceCensus: h.useAudienceCensus }));

import AudienceCensusCard from './AudienceCensusCard';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderCard = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AudienceCensusCard />
    </CssVarsProvider>
  );

const census = {
  total: 1234,
  buckets: { noEmail: 1, banned: 2, syntheticOrSystem: 3, internal: 4, clientOrg: 5, neverLoggedIn: 6, loggedIn: 1213 },
  activeUsers: 900,
  mailable: 850,
  category: 'product_update',
};

beforeEach(() => {
  h.useAudienceCensus.mockReset();
});

describe('AudienceCensusCard', () => {
  it('renders every bucket, the total, the segment and the mailable count', () => {
    h.useAudienceCensus.mockReturnValue({ data: census, isLoading: false, isError: false, refetch: vi.fn() });
    renderCard();

    expect(h.useAudienceCensus).toHaveBeenCalledWith('product_update');
    expect(screen.getByTestId('census-card-noEmail')).toHaveTextContent('1');
    expect(screen.getByTestId('census-card-clientOrg')).toHaveTextContent('5');
    expect(screen.getByTestId('census-card-loggedIn')).toHaveTextContent((1213).toLocaleString());
    expect(screen.getByTestId('census-card-total')).toHaveTextContent((1234).toLocaleString());
    expect(screen.getByTestId('census-card-active')).toHaveTextContent('900');
    expect(screen.getByTestId('census-card-mailable')).toHaveTextContent('850');
    expect(screen.getByTestId('census-card')).toHaveTextContent('Mailable (Product updates)');
  });

  it('shows a retryable error when the census fails', () => {
    const refetch = vi.fn();
    h.useAudienceCensus.mockReturnValue({ data: undefined, isLoading: false, isError: true, refetch });
    renderCard();

    screen.getByTestId('admin-error-retry-btn').click();
    expect(refetch).toHaveBeenCalled();
  });
});
