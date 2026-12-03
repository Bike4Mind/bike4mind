// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import EditModeContent from './EditModeContent';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderEditor = (content: string) => {
  const onEdit = vi.fn();
  render(
    <CssVarsProvider theme={appTheme}>
      <EditModeContent content={content} onCancel={vi.fn()} onEdit={onEdit} />
    </CssVarsProvider>
  );
  return { onEdit, textarea: screen.getByRole('textbox'), send: screen.getByTestId('edit-prompt-send-btn') };
};

describe('EditModeContent', () => {
  it('sends an edited prompt as typed', () => {
    const { onEdit, textarea, send } = renderEditor('original');
    fireEvent.change(textarea, { target: { value: '  revised prompt  ' } });
    fireEvent.click(send);
    expect(onEdit).toHaveBeenCalledWith('  revised prompt  ');
  });

  it.each([
    ['empty', ''],
    ['spaces', '  '],
    ['mixed whitespace', ' \n\t '],
  ])('disables Send and never calls onEdit for a %s prompt', (_label, value) => {
    const { onEdit, textarea, send } = renderEditor('original');
    fireEvent.change(textarea, { target: { value } });
    expect(send).toBeDisabled();
    fireEvent.click(send);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('re-enables Send once real text is typed again', () => {
    const { textarea, send } = renderEditor('original');
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(send).toBeDisabled();
    fireEvent.change(textarea, { target: { value: ' x ' } });
    expect(send).toBeEnabled();
  });
});
