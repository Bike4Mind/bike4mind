import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IDataLakeResearchRunDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import LakeResearchRunningBanner from './LakeResearchRunningBanner';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const run = (status: string) => ({ id: `run-${status}`, status }) as unknown as IDataLakeResearchRunDocument;

const renderBanner = (runs: IDataLakeResearchRunDocument[] | undefined) =>
  render(
    <TestWrapper>
      <LakeResearchRunningBanner runs={runs} />
    </TestWrapper>
  );

describe('LakeResearchRunningBanner', () => {
  it.each(['queued', 'running'])('shows while the newest run is %s', status => {
    renderBanner([run(status), run('completed')]);
    expect(screen.getByTestId('lake-research-running-banner')).toBeInTheDocument();
  });

  it.each(['completed', 'failed'])('hides when the newest run is %s, even if an older one is in flight', status => {
    renderBanner([run(status), run('running')]);
    expect(screen.queryByTestId('lake-research-running-banner')).toBeNull();
  });

  it('hides with no runs and while the runs are still loading', () => {
    renderBanner([]);
    expect(screen.queryByTestId('lake-research-running-banner')).toBeNull();
    renderBanner(undefined);
    expect(screen.queryByTestId('lake-research-running-banner')).toBeNull();
  });

  it('hides when the run finishes on a later render', () => {
    const view = renderBanner([run('running')]);
    expect(screen.getByTestId('lake-research-running-banner')).toBeInTheDocument();
    view.rerender(
      <TestWrapper>
        <LakeResearchRunningBanner runs={[run('completed')]} />
      </TestWrapper>
    );
    expect(screen.queryByTestId('lake-research-running-banner')).toBeNull();
  });
});
