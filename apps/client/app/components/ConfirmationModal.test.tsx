import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useConfirmationModal } from '../hooks/useConfirmation';
import ConfirmationModal from './ConfirmationModal';

const appTheme = extendTheme({ ...getThemeConfig() });
const open = (options: Parameters<ReturnType<typeof useConfirmationModal.getState>['confirm']>[0]) => {
  render(
    <CssVarsProvider theme={appTheme}>
      <ConfirmationModal />
    </CssVarsProvider>
  );
  act(() => useConfirmationModal.getState().confirm(options));
};
const confirmButton = () => screen.getByTestId('confirmation-modal-confirm-btn');

describe('ConfirmationModal', () => {
  beforeEach(() => {
    useConfirmationModal.setState({ open: false });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('closes on a failure by default', async () => {
    open({ title: 'T', onOk: () => Promise.reject(new Error('no')) });
    fireEvent.click(confirmButton());
    await waitFor(() => expect(useConfirmationModal.getState().open).toBe(false));
  });

  it('stays open and usable on a failure with keepOpenOnError, then closes on success', async () => {
    const onOk = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValueOnce(undefined);
    open({ title: 'T', keepOpenOnError: true, onOk });
    fireEvent.click(confirmButton());
    expect(screen.getByRole('progressbar')).toBeTruthy();
    await waitFor(() => expect(confirmButton()).not.toBeDisabled());
    expect(useConfirmationModal.getState().open).toBe(true);

    fireEvent.click(confirmButton());
    await waitFor(() => expect(useConfirmationModal.getState().open).toBe(false));
  });

  it('does not carry keepOpenOnError into the next confirmation', () => {
    open({ title: 'T', keepOpenOnError: true });
    act(() => useConfirmationModal.getState().confirm({ title: 'U' }));
    expect(useConfirmationModal.getState().keepOpenOnError).toBeUndefined();
  });
});
