import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ResolvedCampaignSender } from '@client/app/hooks/data/emailMarketing';
import EmailCampaignSenderSummary from './EmailCampaignSenderSummary';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderSummary = (resolvedSender?: ResolvedCampaignSender, loading?: boolean) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <EmailCampaignSenderSummary resolvedSender={resolvedSender} loading={loading} />
    </CssVarsProvider>
  );

describe('EmailCampaignSenderSummary', () => {
  it('renders nothing without a resolved sender', () => {
    renderSummary();
    expect(screen.queryByTestId('email-job-sender')).toBeNull();
    expect(screen.queryByTestId('email-job-sender-skeleton')).toBeNull();
  });

  it('holds two lines while the sender loads', () => {
    renderSummary(undefined, true);
    expect(screen.getByTestId('email-job-sender-skeleton').children).toHaveLength(2);
  });

  it('shows a known sender instead of the skeleton during a refetch', () => {
    renderSummary({ from: 'news@example.org', source: 'template' }, true);
    expect(screen.getByTestId('email-job-sender-from').textContent).toBe('news@example.org');
    expect(screen.queryByTestId('email-job-sender-skeleton')).toBeNull();
  });

  it("shows the template's From and Reply-to", () => {
    renderSummary({ from: '"News" <news@example.org>', replyTo: 'hello@example.net', source: 'template' });
    expect(screen.getByTestId('email-job-sender-from').textContent).toBe('"News" <news@example.org>');
    expect(screen.getByTestId('email-job-sender-replyto').textContent).toBe('hello@example.net');
    expect(screen.queryByTestId('email-job-sender-global-chip')).toBeNull();
    expect(screen.queryByTestId('email-job-sender-ignored')).toBeNull();
  });

  it('marks the global sender and explains an ignored template sender', () => {
    renderSummary({
      from: 'noreply@example.com',
      source: 'global',
      ignoredReason: "The from address must use the global sender's domain or one of the Campaign Sending Domains.",
    });
    expect(screen.getByTestId('email-job-sender-from').textContent).toBe('noreply@example.com');
    expect(screen.getByTestId('email-job-sender-replyto').textContent).toBe('Same as From');
    expect(screen.getByTestId('email-job-sender-global-chip')).toBeTruthy();
    expect(screen.getByTestId('email-job-sender-ignored').textContent).toContain('Campaign Sending Domains');
  });

  it('says when no global sender is configured', () => {
    renderSummary({ from: '', source: 'global' });
    expect(screen.getByTestId('email-job-sender-from').textContent).toBe('Not configured');
  });
});
