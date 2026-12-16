// @vitest-environment jsdom
import React, { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { ArtifactFilterPopover } from './ArtifactFilterPopover';

const appTheme = extendTheme({ ...getThemeConfig() });

const toggle = (values: string[], value: string) =>
  values.includes(value) ? values.filter(existing => existing !== value) : [...values, value];

function Harness({ initialAccess = [], initialType = [] }: { initialAccess?: string[]; initialType?: string[] }) {
  const [access, setAccess] = useState<string[]>(initialAccess);
  const [type, setType] = useState<string[]>(initialType);
  return (
    <CssVarsProvider theme={appTheme}>
      <ArtifactFilterPopover
        groups={[
          {
            id: 'access',
            label: 'Access',
            options: [
              { value: 'public', label: 'Public', count: 6 },
              { value: 'passphrase', label: 'Passphrase', count: 10 },
            ],
            selected: access,
            onToggle: value => setAccess(current => toggle(current, value)),
          },
          {
            id: 'type',
            label: 'Type',
            options: [{ value: 'html', label: 'HTML', count: 14 }],
            selected: type,
            onToggle: value => setType(current => toggle(current, value)),
          },
        ]}
        onClearAll={() => {
          setAccess([]);
          setType([]);
        }}
      />
      <button data-testid="outside">outside</button>
    </CssVarsProvider>
  );
}

const button = () => screen.getByTestId('artifact-library-filter-btn');

describe('ArtifactFilterPopover', () => {
  it('opens checkbox groups with their counts', () => {
    render(<Harness />);
    expect(screen.queryByTestId('artifact-library-filter-popover')).toBeNull();
    fireEvent.click(button());

    const popover = screen.getByTestId('artifact-library-filter-popover');
    const access = within(popover).getByRole('group', { name: 'Access' });
    expect(access).toHaveTextContent('Public6');
    expect(access).toHaveTextContent('Passphrase10');
    expect(within(popover).getByRole('group', { name: 'Type' })).toHaveTextContent('HTML14');
    expect(button()).toHaveAttribute('aria-expanded', 'true');
  });

  it('shows a pill per active filter and the active count on the button', () => {
    render(<Harness />);
    fireEvent.click(button());
    fireEvent.click(screen.getByTestId('artifact-filter-access-public'));

    expect(screen.getByTestId('artifact-filter-access-public')).toBeChecked();
    expect(button()).toHaveTextContent('Filter \u00b7 1');
    expect(screen.getByTestId('artifact-filter-pill-access-public')).toHaveTextContent('Public');
    expect(screen.queryByTestId('artifact-library-filter-clear-btn')).toBeNull();

    fireEvent.click(screen.getByTestId('artifact-filter-type-html'));
    expect(button()).toHaveTextContent('Filter \u00b7 2');
    expect(screen.getByTestId('artifact-library-filter-clear-btn')).toBeInTheDocument();
  });

  it('removes one filter from its pill and all of them with Clear', () => {
    render(<Harness initialAccess={['public', 'passphrase']} initialType={['html']} />);
    expect(button()).toHaveTextContent('Filter \u00b7 3');

    fireEvent.click(screen.getByLabelText('Remove Public filter'));
    expect(screen.queryByTestId('artifact-filter-pill-access-public')).toBeNull();
    expect(button()).toHaveTextContent('Filter \u00b7 2');

    fireEvent.click(screen.getByTestId('artifact-library-filter-clear-btn'));
    expect(button()).toHaveTextContent(/^Filter$/);
    expect(screen.queryByTestId('artifact-filter-pill-type-html')).toBeNull();
  });

  it('closes on Escape, returning focus to the button, and on a click outside', () => {
    render(<Harness />);
    fireEvent.click(button());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('artifact-library-filter-popover')).toBeNull();
    expect(button()).toHaveFocus();

    fireEvent.click(button());
    fireEvent.mouseDown(screen.getByTestId('outside'));
    expect(screen.queryByTestId('artifact-library-filter-popover')).toBeNull();
  });
});
