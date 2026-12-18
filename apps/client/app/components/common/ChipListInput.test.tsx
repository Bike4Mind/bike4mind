import React, { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { normalizeDomainEntry } from '@bike4mind/common';

import { ChipListInput } from './ChipListInput';

const appTheme = extendTheme({ ...getThemeConfig() });

const Harness = ({ initial = [], readOnly = false }: { initial?: string[]; readOnly?: boolean }) => {
  const [values, setValues] = useState(initial);
  return (
    <CssVarsProvider theme={appTheme}>
      <ChipListInput
        testId="chips"
        values={values}
        onChange={setValues}
        readOnly={readOnly}
        normalize={raw => normalizeDomainEntry(raw) || null}
      />
    </CssVarsProvider>
  );
};

const chipTexts = () => Array.from(screen.queryByTestId('chips-chips')?.children ?? []).map(chip => chip.textContent);

describe('ChipListInput', () => {
  it('normalises each entry of a multi-entry paste and dedupes', () => {
    render(<Harness />);
    fireEvent.paste(screen.getByTestId('chips-input'), {
      clipboardData: { getData: () => 'https://www.example.com/a, foo.org\nEXAMPLE.com' },
    });
    expect(chipTexts()).toEqual(['example.com', 'foo.org']);
  });

  it('adds on Enter and on comma, and drops entries that normalise to nothing', () => {
    render(<Harness />);
    const input = screen.getByTestId('chips-input');
    fireEvent.change(input, { target: { value: 'a.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: 'b.org' } });
    fireEvent.keyDown(input, { key: ',' });
    fireEvent.change(input, { target: { value: 'a.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: '***' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(chipTexts()).toEqual(['a.com', 'b.org']);
    expect(input).toHaveValue('');
  });

  it('tells the user which entry was rejected and clears the message on the next keystroke', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <ChipListInput
          testId="chips"
          values={[]}
          onChange={() => {}}
          normalize={raw => normalizeDomainEntry(raw) || null}
          rejectedMessage="Enter a site name."
        />
      </CssVarsProvider>
    );
    const input = screen.getByTestId('chips-input');
    fireEvent.change(input, { target: { value: 'hello world' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('chips-rejected')).toHaveTextContent('Enter a site name. Not added: hello world');
    fireEvent.change(input, { target: { value: 'a' } });
    expect(screen.queryByTestId('chips-rejected')).toBeNull();
  });

  it('puts ariaLabel on the input', () => {
    render(
      <CssVarsProvider theme={appTheme}>
        <ChipListInput testId="chips" values={[]} onChange={() => {}} ariaLabel="Never use" />
      </CssVarsProvider>
    );
    expect(screen.getByTestId('chips-input')).toHaveAttribute('aria-label', 'Never use');
  });

  // userEvent, not fireEvent: only userEvent refuses to click through `pointer-events: none`,
  // which Joy puts on the Chip end decorator that hosts the remove button.
  it('removes a chip on a pointer click', async () => {
    render(<Harness initial={['a.com', 'b.org']} />);
    await userEvent.click(within(screen.getByTestId('chips-chips')).getByTestId('chips-remove-a.com'));
    expect(chipTexts()).toEqual(['b.org']);
  });

  it('hides the input and the remove buttons when read only', () => {
    render(<Harness initial={['a.com']} readOnly />);
    expect(screen.queryByTestId('chips-input')).toBeNull();
    expect(screen.queryByTestId('chips-remove-a.com')).toBeNull();
    expect(chipTexts()).toEqual(['a.com']);
  });
});
