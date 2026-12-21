import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import EmailRecipientPreview from './EmailRecipientPreview';

const h = vi.hoisted(() => ({ usePreviewForUser: vi.fn() }));
vi.mock('@client/app/hooks/data/emailMarketing', () => ({ usePreviewForUser: h.usePreviewForUser }));

const appTheme = extendTheme({ ...getThemeConfig() });
const rendered = {
  subject: 'Issue 1 override',
  preheader: 'Short teaser',
  html: '<body><a href="https://app.example.com/email/unsubscribe#token=preview-token">U</a></body>',
  text: 'Short teaser\n\nHello Ada',
};
const query = (over: Record<string, unknown> = {}) => ({
  data: rendered,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
  ...over,
});

const renderPreview = (props: Partial<Parameters<typeof EmailRecipientPreview>[0]> = {}) => {
  const onSelectionChange = vi.fn();
  render(
    <CssVarsProvider theme={appTheme}>
      <EmailRecipientPreview
        jobId="job-1"
        isDirty={false}
        isTestMode={false}
        currentUserId="admin-1"
        sampleRecipients={[
          { id: 'u2', email: 'ada@example.com', name: 'Ada', type: 'user' },
          { id: 's1', email: 'sub@example.com', type: 'subscriber' },
          { id: 'direct-1', email: 'raw@example.com', type: 'direct' },
        ]}
        selection={null}
        onSelectionChange={onSelectionChange}
        {...props}
      />
    </CssVarsProvider>
  );
  return { onSelectionChange };
};

beforeEach(() => {
  h.usePreviewForUser.mockReset();
  h.usePreviewForUser.mockReturnValue(query());
});

describe('EmailRecipientPreview', () => {
  it('renders the subject, preheader, sandboxed HTML and text part for the admin by default', () => {
    renderPreview({ isTestMode: true });

    expect(h.usePreviewForUser).toHaveBeenLastCalledWith({ jobId: 'job-1', userId: 'admin-1', type: 'user' });
    expect(screen.getByTestId('email-job-preview-subject')).toHaveTextContent('[TEST] Issue 1 override');
    expect(screen.getByTestId('email-job-preview-preheader')).toHaveTextContent('Short teaser');
    const frame = screen.getByTestId('email-job-preview-iframe');
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('srcdoc')).toContain('/email/unsubscribe#token=preview-token');
    expect(screen.getByTestId('email-job-preview-text').textContent).toBe('Short teaser\n\nHello Ada');
  });

  it('flags bonus tokens no bonus fills', () => {
    h.usePreviewForUser.mockReturnValue(
      query({ data: { ...rendered, unresolvedTokens: ['{{bonusEndsAt}}', '{{bonusClaimBy:voice}}'] } })
    );
    renderPreview();
    expect(screen.getByTestId('email-compose-unresolved-tokens')).toHaveTextContent(
      '{{bonusEndsAt}}, {{bonusClaimBy:voice}} have no bonus to fill them.'
    );
  });

  it('shows no token warning when the preview has none left', () => {
    h.usePreviewForUser.mockReturnValue(query({ data: { ...rendered, unresolvedTokens: [] } }));
    renderPreview();
    expect(screen.queryByTestId('email-compose-unresolved-tokens')).not.toBeInTheDocument();
  });

  it('previews a chosen subscriber and offers no bare-address recipient', async () => {
    const { onSelectionChange } = renderPreview();

    fireEvent.click(screen.getByRole('combobox'));
    const options = await screen.findAllByRole('option');
    expect(options.map(o => o.textContent)).toEqual(['Me', 'ada@example.com - Ada', 'sub@example.com']);
    fireEvent.click(screen.getByRole('option', { name: 'sub@example.com' }));
    expect(onSelectionChange).toHaveBeenCalledWith({ id: 's1', type: 'subscriber' });
  });

  it('queries the selected recipient', () => {
    renderPreview({ selection: { id: 's1', type: 'subscriber' } });
    expect(h.usePreviewForUser).toHaveBeenLastCalledWith({ jobId: 'job-1', userId: 's1', type: 'subscriber' });
  });

  it('marks the preview stale and disables refresh while the form is dirty', () => {
    renderPreview({ isDirty: true });
    expect(screen.getByTestId('email-job-preview-dirty')).toBeInTheDocument();
    expect(screen.getByTestId('email-job-preview-refresh-btn')).toBeDisabled();
  });

  it('asks for a save before an unsaved campaign can be previewed', () => {
    renderPreview({ jobId: undefined });
    expect(h.usePreviewForUser).toHaveBeenLastCalledWith(null);
    expect(screen.getByTestId('email-job-preview-unsaved')).toBeInTheDocument();
  });

  it('shows an error when the recipient cannot be rendered', () => {
    h.usePreviewForUser.mockReturnValue(query({ data: undefined, isError: true }));
    renderPreview();
    expect(screen.getByTestId('email-job-preview-error')).toBeInTheDocument();
    expect(screen.queryByTestId('email-job-preview-iframe')).toBeNull();
  });

  it('refetches on refresh', () => {
    const refetch = vi.fn();
    h.usePreviewForUser.mockReturnValue(query({ refetch }));
    renderPreview();
    fireEvent.click(screen.getByTestId('email-job-preview-refresh-btn'));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
