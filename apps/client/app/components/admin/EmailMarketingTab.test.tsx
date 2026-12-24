import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('./email/EmailTemplatesPanel', () => ({ default: () => <div data-testid="email-templates-panel-stub" /> }));
vi.mock('./email/EmailJobsPanel', () => ({
  default: ({ initialJobId, initialSection }: { initialJobId?: string; initialSection?: string }) => (
    <div
      data-testid="email-campaigns-panel-stub"
      data-initial-job-id={initialJobId ?? ''}
      data-initial-section={initialSection ?? ''}
    />
  ),
}));
vi.mock('./email/AudienceCensusCard', () => ({ default: () => <div data-testid="email-audience-panel-stub" /> }));
const router = vi.hoisted(() => ({ search: {} as Record<string, unknown>, navigate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({
  useSearch: () => router.search,
  useNavigate: () => router.navigate,
}));

import EmailMarketingTab from './EmailMarketingTab';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderTab = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <EmailMarketingTab />
    </CssVarsProvider>
  );

describe('EmailMarketingTab', () => {
  beforeEach(() => {
    router.search = {};
    router.navigate.mockClear();
  });

  it('opens with the page header: title, description and the help action', () => {
    const { container } = renderTab();
    const header = screen.getByTestId('admin-page-header');

    expect(container.firstElementChild?.firstElementChild).toBe(header);
    expect(within(header).getByRole('heading', { level: 1 })).toHaveTextContent(/^Email marketing$/);
    expect(header).toHaveTextContent('Reusable email templates and the campaigns that send them');
    expect(within(header).getByTestId('help-button-admin-email-marketing')).toBeInTheDocument();
  });

  it('opens on templates and switches between the templates and campaigns views', () => {
    renderTab();
    const templates = screen.getByTestId('email-marketing-views-templates-btn');
    const campaigns = screen.getByTestId('email-marketing-views-campaigns-btn');

    expect(templates).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('email-templates-panel-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('email-campaigns-panel-stub')).not.toBeInTheDocument();

    fireEvent.click(campaigns);
    expect(campaigns).toHaveAttribute('aria-pressed', 'true');
    expect(templates).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByTestId('email-campaigns-panel-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('email-templates-panel-stub')).not.toBeInTheDocument();

    fireEvent.click(templates);
    expect(screen.getByTestId('email-templates-panel-stub')).toBeInTheDocument();
  });

  it('shows the audience census only on the audience view', () => {
    renderTab();
    expect(screen.queryByTestId('email-audience-panel-stub')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('email-marketing-views-audience-btn'));
    expect(screen.getByTestId('email-audience-panel-stub')).toBeInTheDocument();
    expect(screen.queryByTestId('email-templates-panel-stub')).not.toBeInTheDocument();
    expect(screen.queryByTestId('email-campaigns-panel-stub')).not.toBeInTheDocument();
  });

  it('opens a linked campaign at its section, then clears the link from the URL', () => {
    router.search = { emailCampaign: '6b254087d5b2aa070365855c', campaignSection: 'reward' };
    renderTab();

    expect(screen.getByTestId('email-marketing-views-campaigns-btn')).toHaveAttribute('aria-pressed', 'true');
    const panel = screen.getByTestId('email-campaigns-panel-stub');
    expect(panel).toHaveAttribute('data-initial-job-id', '6b254087d5b2aa070365855c');
    expect(panel).toHaveAttribute('data-initial-section', 'reward');

    expect(router.navigate).toHaveBeenCalledTimes(1);
    const { search, replace } = router.navigate.mock.calls[0][0] as {
      search: (previous: Record<string, unknown>) => Record<string, unknown>;
      replace: boolean;
    };
    expect(replace).toBe(true);
    expect(search({ tab: 'email-marketing', emailCampaign: 'x', campaignSection: 'reward' })).toEqual({
      tab: 'email-marketing',
      emailView: undefined,
      emailCampaign: undefined,
      campaignSection: undefined,
    });
  });

  it('opens the view a link names, and leaves a link without a campaign in the URL', () => {
    router.search = { emailView: 'campaigns' };
    renderTab();

    expect(screen.getByTestId('email-marketing-views-campaigns-btn')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('email-campaigns-panel-stub')).toHaveAttribute('data-initial-job-id', '');
    expect(router.navigate).not.toHaveBeenCalled();
  });
});
