import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import LakeGrantOffersBanner from './LakeGrantOffersBanner';

const acceptMutate = vi.fn();
const declineMutate = vi.fn();
const answerMutate = vi.fn();
const refetch = vi.fn();
let state: { data?: { offers: unknown[]; notices: unknown[] }; isError?: boolean };

vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useOwnLakeGrantOffers: () => ({ ...state, refetch }),
  useAcceptLakeGrantOffer: () => ({ mutate: acceptMutate, isPending: false }),
  useDeclineLakeGrantOffer: () => ({ mutate: declineMutate, isPending: false }),
  useAnswerLakeGrantNotice: () => ({ mutate: answerMutate, isPending: false }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const OFFER = {
  id: 'offer1',
  dataLakeId: 'lake1',
  lakeName: 'Lake One',
  role: 'curator',
  offeredByName: 'Olive',
  expiresAt: new Date('2027-01-05T00:00:00Z'),
};
const NOTICE = { dataLakeId: 'lake2', lakeName: 'Lake Two', role: 'reader', grantedByName: 'Gus' };

describe('LakeGrantOffersBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state = { data: { offers: [], notices: [] } };
  });

  it('renders nothing with no offers and no notices', () => {
    render(<LakeGrantOffersBanner />, { wrapper: Wrapper });
    expect(screen.queryByTestId('lake-grant-offers-banner')).toBeNull();
  });

  it('shows a retryable error when the initial access-offer read fails', async () => {
    state = { isError: true };
    const user = userEvent.setup();
    render(<LakeGrantOffersBanner />, { wrapper: Wrapper });
    expect(screen.getByTestId('lake-grant-offers-error')).toHaveTextContent('Could not load access offers');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('keeps previously loaded offers visible beside a refresh error', () => {
    state = { data: { offers: [OFFER], notices: [] }, isError: true };
    render(<LakeGrantOffersBanner />, { wrapper: Wrapper });
    expect(screen.getByTestId('lake-grant-offers-error')).toBeInTheDocument();
    expect(screen.getByTestId('lake-grant-offer-offer1')).toBeInTheDocument();
  });

  it('states what a curator offer means and accepts or declines it', async () => {
    state = { data: { offers: [OFFER], notices: [] } };
    const user = userEvent.setup();
    render(<LakeGrantOffersBanner />, { wrapper: Wrapper });
    expect(screen.getByTestId('lake-grant-offer-offer1').textContent).toMatch(/instructions can enter your chats/);
    await user.click(screen.getByTestId('lake-grant-offer-accept-btn'));
    expect(acceptMutate).toHaveBeenCalledWith({ offerId: 'offer1' });
    await user.click(screen.getByTestId('lake-grant-offer-decline-btn'));
    expect(declineMutate).toHaveBeenCalledWith({ offerId: 'offer1' });
  });

  it('offers keep or leave for an existing grant from outside the user organizations', async () => {
    state = { data: { offers: [], notices: [NOTICE] } };
    const user = userEvent.setup();
    render(<LakeGrantOffersBanner />, { wrapper: Wrapper });
    await user.click(screen.getByTestId('lake-grant-notice-leave-btn'));
    expect(answerMutate).toHaveBeenCalledWith({ dataLakeId: 'lake2', answer: 'leave' });
    await user.click(screen.getByTestId('lake-grant-notice-keep-btn'));
    expect(answerMutate).toHaveBeenCalledWith({ dataLakeId: 'lake2', answer: 'keep' });
  });
});
