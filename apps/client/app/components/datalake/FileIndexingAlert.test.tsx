import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import FileIndexingAlert from './FileIndexingAlert';

vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'me' } }) }));
vi.mock('@client/app/hooks/data/useRetryVectorize', () => ({ useRetryVectorize: () => ({}) }));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('FileIndexingAlert', () => {
  it('renders the alert glyph when the file carries a stored processing error', () => {
    render(
      <TestWrapper>
        <FileIndexingAlert file={{ id: 'f1', userId: 'me', error: 'the per-run embedding budget ($0) is exhausted' }} />
      </TestWrapper>
    );
    expect(screen.getByTestId('datalake-file-error-f1')).toBeInTheDocument();
  });

  it('renders nothing for a healthy file', () => {
    const { container } = render(
      <TestWrapper>
        <FileIndexingAlert file={{ id: 'f2', userId: 'me', error: undefined }} />
      </TestWrapper>
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the repair state, not the stored error, for a file short of vectors', () => {
    render(
      <TestWrapper>
        <FileIndexingAlert
          file={{ id: 'f3', userId: 'someone-else', chunkCount: 4, error: 'x', vectorizeFailureCause: 'credits' }}
        />
      </TestWrapper>
    );
    expect(screen.getByTestId('vector-repair-icon-f3').getAttribute('aria-label')).toBe(
      "This file isn't searchable. Its owner can retry it."
    );
  });

  it('renders nothing for a searchable file that still holds an old error', () => {
    const { container } = render(
      <TestWrapper>
        <FileIndexingAlert file={{ id: 'f4', userId: 'me', vectorized: true, error: 'old' }} />
      </TestWrapper>
    );
    expect(container).toBeEmptyDOMElement();
  });
});
