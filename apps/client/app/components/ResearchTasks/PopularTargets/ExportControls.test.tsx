import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import ExportControls from './ExportControls';

vi.mock('./hooks', () => ({
  useExportCSV: () => vi.fn(),
  useDownloadTemplate: () => vi.fn(),
  useImportCSV: () => ({ mutate: vi.fn(), isPending: false }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

describe('ExportControls', () => {
  it('names the import button after its tooltip', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <ExportControls />
      </CssVarsProvider>
    );
    expect(screen.getByRole('button', { name: 'Import CSV' })).toBeInTheDocument();
  });
});
