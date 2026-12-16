import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { ArtifactVersionsPanel } from './ArtifactVersionsPanel';

const h = vi.hoisted(() => ({ versions: vi.fn() }));
vi.mock('@client/app/hooks/data/artifacts', () => ({
  useArtifactVersions: h.versions,
  useSubscribeToArtifactVersions: () => undefined,
}));

const theme = extendTheme({ ...getThemeConfig() });
const renderPanel = () =>
  render(
    <CssVarsProvider theme={theme}>
      <ArtifactVersionsPanel
        artifactId="a1"
        currentVersion={3}
        updatedAt={new Date(Date.now() - 2 * 3_600_000)}
        selectedVersion={3}
        onSelect={vi.fn()}
      />
    </CssVarsProvider>
  );

describe('ArtifactVersionsPanel', () => {
  beforeEach(() => h.versions.mockReset());

  it('shows the current version when no history is stored', () => {
    h.versions.mockReturnValue({ data: [], isPending: false, error: null });
    renderPanel();
    expect(screen.getByTestId('artifact-version-3')).toHaveTextContent('v3Latest2h ago');
  });

  it('invents no version while loading or after a failed load', () => {
    h.versions.mockReturnValue({ data: undefined, isPending: true, error: null });
    const { unmount } = renderPanel();
    expect(screen.queryByTestId('artifact-version-3')).not.toBeInTheDocument();
    unmount();

    h.versions.mockReturnValue({ data: undefined, isPending: false, error: new Error('down') });
    renderPanel();
    expect(screen.queryByTestId('artifact-version-3')).not.toBeInTheDocument();
    expect(screen.getByText('Could not load versions.')).toBeInTheDocument();
  });
});
