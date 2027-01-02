import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import BulkActionsPanel from './BulkActionsPanel';

const appTheme = extendTheme({ ...getThemeConfig() });

describe('BulkActionsPanel', () => {
  it('omits the hidden actions and keeps download and delete', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <BulkActionsPanel
          pos={{ top: 0, left: 0 }}
          selectedCount={1}
          selectableCount={1}
          hiddenActions={['share', 'project', 'favorite', 'tags']}
          onClose={vi.fn()}
          onToggleSelectAll={vi.fn()}
          onShare={vi.fn()}
          onFavorite={vi.fn()}
          onAddToProject={vi.fn()}
          onAddTags={vi.fn()}
          onDownload={vi.fn()}
          onDelete={vi.fn()}
        />
      </CssVarsProvider>
    );

    for (const key of ['share', 'project', 'favorite', 'tags'])
      expect(screen.queryByTestId(`sidenav-bulk-${key}`)).toBeNull();
    expect(screen.getByTestId('sidenav-bulk-download')).toBeInTheDocument();
    expect(screen.getByTestId('sidenav-bulk-delete')).toBeInTheDocument();
  });

  it('omits delete when it is hidden', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <BulkActionsPanel
          pos={{ top: 0, left: 0 }}
          selectedCount={1}
          selectableCount={1}
          hiddenActions={['delete']}
          onClose={vi.fn()}
          onToggleSelectAll={vi.fn()}
          onShare={vi.fn()}
          onFavorite={vi.fn()}
          onAddToProject={vi.fn()}
          onAddTags={vi.fn()}
          onDownload={vi.fn()}
          onDelete={vi.fn()}
        />
      </CssVarsProvider>
    );

    expect(screen.queryByTestId('sidenav-bulk-delete')).toBeNull();
    expect(screen.getByTestId('sidenav-bulk-download')).toBeInTheDocument();
  });
});
