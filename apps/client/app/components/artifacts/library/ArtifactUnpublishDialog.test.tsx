// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { ArtifactUnpublishDialog } from './ArtifactUnpublishDialog';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderDialog = (onConfirm: () => void) => {
  const ui = (props: { pending?: boolean }) => (
    <CssVarsProvider theme={appTheme}>
      <ArtifactUnpublishDialog
        open
        title="My page"
        hasArtifact
        pending={props.pending ?? false}
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />
    </CssVarsProvider>
  );
  const view = render(ui({}));
  return { rerender: (props: { pending?: boolean }) => view.rerender(ui(props)) };
};

const confirmBtn = () => screen.getByTestId('artifact-unpublish-confirm-btn');

describe('ArtifactUnpublishDialog', () => {
  it('calls onConfirm once when the confirm button is double-clicked', () => {
    const onConfirm = vi.fn();
    renderDialog(onConfirm);

    fireEvent.click(confirmBtn());
    fireEvent.click(confirmBtn());

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('lets the user confirm again after a failed request', () => {
    const onConfirm = vi.fn();
    const { rerender } = renderDialog(onConfirm);

    fireEvent.click(confirmBtn());
    rerender({ pending: true });
    rerender({ pending: false });
    fireEvent.click(confirmBtn());

    expect(onConfirm).toHaveBeenCalledTimes(2);
  });
});
