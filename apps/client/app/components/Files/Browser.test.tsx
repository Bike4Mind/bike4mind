import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Dropdown, Menu, MenuButton, MenuItem } from '@mui/joy';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import FileBrowser from './Browser';
import { useFileBrowser } from './fileBrowserStore';

const MoreMenu = ({ id }: { id: string }) => (
  <Dropdown>
    <MenuButton data-testid={`${id}-btn`}>More</MenuButton>
    <Menu data-testid={`${id}-menu`}>
      <MenuItem data-testid={`${id}-item`}>Action</MenuItem>
    </Menu>
  </Dropdown>
);

vi.mock('./Browser/Content', () => ({ default: () => <MoreMenu id="file-browser-stub-more" /> }));
vi.mock('../DataLakeWizard/DataLakeWizardModal', () => ({ default: () => null }));
vi.mock('../DataLakeWizard/DataLakeManagerPanel', () => ({ default: () => <MoreMenu id="manager-stub-more" /> }));

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (ui: ReactNode) => <CssVarsProvider theme={appTheme}>{ui}</CssVarsProvider>;

describe('FileBrowser Escape handling', () => {
  const closeManager = vi.fn();
  const setOpen = vi.fn();

  beforeEach(() => {
    closeManager.mockClear();
    setOpen.mockClear();
    useDataLakeWizardStore.setState({ isManagerOpen: false, closeManager });
    useFileBrowser.setState({ open: false, setOpen });
  });

  afterEach(() => {
    useDataLakeWizardStore.setState({ isManagerOpen: false });
    useFileBrowser.setState({ open: false });
  });

  describe('data lake manager', () => {
    const renderManager = () => {
      useDataLakeWizardStore.setState({ isManagerOpen: true });
      render(wrap(<FileBrowser />));
    };

    it('lets Escape close an open More menu without closing the manager', async () => {
      renderManager();
      fireEvent.click(screen.getByTestId('manager-stub-more-btn'));
      const item = await screen.findByTestId('manager-stub-more-item');

      fireEvent.keyDown(item, { key: 'Escape' });

      await waitFor(() => expect(screen.queryByTestId('manager-stub-more-item')).toBeNull());
      expect(closeManager).not.toHaveBeenCalled();
      expect(screen.getByTestId('data-lake-manager-modal')).toBeInTheDocument();
    });

    it('closes the manager on Escape when no menu is open', () => {
      renderManager();

      fireEvent.keyDown(screen.getByTestId('data-lake-manager-modal'), { key: 'Escape' });

      expect(closeManager).toHaveBeenCalledTimes(1);
    });

    it('still closes the manager from the close button', () => {
      renderManager();

      fireEvent.click(screen.getByTestId('data-lake-manager-close-btn'));

      expect(closeManager).toHaveBeenCalledTimes(1);
    });
  });

  describe('file browser', () => {
    const renderBrowser = () => {
      useFileBrowser.setState({ open: true });
      render(wrap(<FileBrowser />));
    };

    it('lets Escape close an open menu without closing the file browser', async () => {
      renderBrowser();
      fireEvent.click(screen.getByTestId('file-browser-stub-more-btn'));
      const item = await screen.findByTestId('file-browser-stub-more-item');

      fireEvent.keyDown(item, { key: 'Escape' });

      await waitFor(() => expect(screen.queryByTestId('file-browser-stub-more-item')).toBeNull());
      expect(setOpen).not.toHaveBeenCalled();
      expect(screen.getByTestId('file-browser-dialog')).toBeInTheDocument();
    });

    it('closes the file browser on Escape when no menu is open', () => {
      renderBrowser();

      fireEvent.keyDown(screen.getByTestId('file-browser-dialog'), { key: 'Escape' });

      expect(setOpen).toHaveBeenCalledWith(false);
    });

    it('still closes the file browser from the close button', () => {
      renderBrowser();

      fireEvent.click(screen.getByTestId('file-browser-close-btn'));

      expect(setOpen).toHaveBeenCalledWith(false);
    });
  });
});
