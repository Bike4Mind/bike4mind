import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal, ModalDialog } from '@mui/joy';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import RemoveSpaceShareDialog from './RemoveSpaceShareDialog';

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (children: ReactNode) => <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>;

const renderNested = (pending: boolean) => {
  const onClose = vi.fn();
  const onOuterClose = vi.fn();
  render(
    wrap(
      <Modal open onClose={onOuterClose}>
        <ModalDialog>
          <RemoveSpaceShareDialog open itemNoun="notebook" pending={pending} onConfirm={vi.fn()} onClose={onClose} />
        </ModalDialog>
      </Modal>
    )
  );
  return { onClose, onOuterClose, user: userEvent.setup({ pointerEventsCheck: 0 }) };
};

const backdrop = () =>
  screen.getByTestId('space-share-remove-modal').closest('.MuiModal-root')!.querySelector('.MuiModal-backdrop')!;

describe('RemoveSpaceShareDialog', () => {
  it('cannot be dismissed while the removal is pending, nor can the modal around it', async () => {
    const { onClose, onOuterClose, user } = renderNested(true);
    screen.getByTestId('space-share-remove-modal').focus();
    await user.keyboard('{Escape}');
    await user.click(backdrop());
    expect(screen.getByTestId('space-share-remove-close')).toBeDisabled();
    await user.click(screen.getByTestId('space-share-remove-close'));
    expect(onClose).not.toHaveBeenCalled();
    expect(onOuterClose).not.toHaveBeenCalled();
  });

  it('closes on Escape, backdrop and the X when nothing is pending', async () => {
    const { onClose, onOuterClose, user } = renderNested(false);
    screen.getByTestId('space-share-remove-modal').focus();
    await user.keyboard('{Escape}');
    await user.click(backdrop());
    await user.click(screen.getByTestId('space-share-remove-close'));
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(onOuterClose).not.toHaveBeenCalled();
  });
});
