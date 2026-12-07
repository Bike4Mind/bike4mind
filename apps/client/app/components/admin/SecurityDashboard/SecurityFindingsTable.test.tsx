import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { SecurityFindingsTable, stripMarkdownEmphasis } from './SecurityFindingsTable';

const theme = extendTheme({ ...getThemeConfig() });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={theme}>{children}</CssVarsProvider>
);
describe('SecurityFindingsTable', () => {
  it('opens the complete finding from its row and closes the detail', () => {
    render(
      <SecurityFindingsTable
        rows={[
          {
            id: 'one',
            title: 'Synthetic finding',
            severity: 'high',
            description: 'Details',
            recommendation: 'Review configuration',
            documentationUrl: 'javascript:alert(1)',
          },
        ]}
        testId="security-test"
        onRetry={vi.fn()}
      />,
      { wrapper }
    );
    fireEvent.click(screen.getByTestId('security-test-finding-one'));
    expect(screen.getByTestId('security-test-detail')).toHaveTextContent('Review configuration');
    expect(screen.queryByTestId('security-test-guidance-link')).toBeNull();
    fireEvent.click(screen.getByTestId('security-test-close-btn'));
    expect(screen.queryByTestId('security-test-detail')).toBeNull();
  });
  it('offers a retry when there are no findings', () => {
    const retry = vi.fn();
    render(<SecurityFindingsTable rows={[]} testId="security-test" onRetry={retry} />, { wrapper });
    fireEvent.click(screen.getByTestId('security-test-refresh-btn'));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('gives each finding the pill of its severity', () => {
    const finding = (severity: string) => ({ id: severity, title: `A ${severity} finding`, severity, description: '' });
    render(
      <SecurityFindingsTable
        rows={['critical', 'high', 'medium', 'low', 'P1'].map(finding)}
        testId="security-test"
        onRetry={vi.fn()}
      />,
      { wrapper }
    );
    const pill = (severity: string) => screen.getByTestId(`security-test-severity-${severity}`);
    expect(pill('critical')).toHaveTextContent('Critical');
    expect(pill('critical')).toHaveAttribute('data-tone', 'bad');
    expect(pill('high')).toHaveAttribute('data-tone', 'warn');
    expect(pill('medium')).toHaveAttribute('data-tone', 'info');
    expect(pill('low')).toHaveAttribute('data-tone', 'neutral');
    expect(pill('P1')).toHaveTextContent('P1');
    expect(pill('P1')).toHaveAttribute('data-tone', 'warn');
  });

  it('clamps a summary to two lines of plain text and keeps the full text in the detail', () => {
    const description = 'The header **Strict-Transport-Security** is `missing` on *every* response.';
    render(
      <SecurityFindingsTable
        rows={[{ id: 'one', title: 'Synthetic finding', severity: 'medium', description }]}
        testId="security-test"
        onRetry={vi.fn()}
      />,
      { wrapper }
    );
    const summary = screen.getByTestId('security-test-summary-one');
    expect(summary).toHaveTextContent(/^The header Strict-Transport-Security is missing on every response\.$/);
    expect(summary).toHaveStyle({ WebkitLineClamp: '2', overflow: 'hidden' });
    expect(summary.closest('td')).toHaveAttribute('data-cell-wrap');

    fireEvent.click(screen.getByTestId('security-test-finding-one'));
    expect(screen.getByTestId('security-test-detail')).toHaveTextContent(description);
  });
});

describe('stripMarkdownEmphasis', () => {
  it.each([
    ['**bold** and __bold__', 'bold and bold'],
    ['*italic* and _italic_', 'italic and italic'],
    ['run `aws s3 ls` first', 'run aws s3 ls first'],
    ['**Risk:** a *public* bucket', 'Risk: a public bucket'],
  ])('drops the markers from %s', (text, plain) => {
    expect(stripMarkdownEmphasis(text)).toBe(plain);
  });

  it.each([
    'the policy allows s3:* on logs/* and exports/*',
    'set max_session_duration and min_tls_version',
    '2 * 3 * 4',
    'a lone * or _ stays',
  ])('leaves %s alone', text => {
    expect(stripMarkdownEmphasis(text)).toBe(text);
  });
});
