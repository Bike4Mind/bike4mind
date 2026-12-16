// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { StatusSegments } from './StatusSegments';

const appTheme = extendTheme({ ...getThemeConfig() });

const FACETS = {
  all: 48,
  live: 22,
  notPublished: 26,
  byAccess: { public: 0, passphrase: 0, domain: 0, organization: 0, project: 0, private: 0 },
  byType: {},
};

const renderSegments = (props: Partial<React.ComponentProps<typeof StatusSegments>> = {}) => {
  const onChange = vi.fn();
  render(
    <CssVarsProvider theme={appTheme}>
      <StatusSegments value="live" onChange={onChange} facets={FACETS} {...props} />
    </CssVarsProvider>
  );
  return onChange;
};

describe('StatusSegments', () => {
  it('shows Live, All and Not published in order, each with its count', () => {
    renderSegments();
    const buttons = screen.getAllByRole('button');
    expect(buttons.map(button => button.textContent)).toEqual(['Live 22', 'All 48', 'Not published 26']);
    expect(screen.getByTestId('artifact-filter-status-live').querySelector('[data-pulsing]')).not.toBeNull();
  });

  it('marks only the selected segment as pressed', () => {
    renderSegments({ value: 'all' });
    expect(screen.getByTestId('artifact-filter-status-all')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('artifact-filter-status-live')).toHaveAttribute('aria-pressed', 'false');
  });

  it('reports the clicked segment', () => {
    const onChange = renderSegments();
    fireEvent.click(screen.getByTestId('artifact-filter-status-notPublished'));
    expect(onChange).toHaveBeenCalledWith('notPublished');
  });

  it('leaves the counts out until the facets load', () => {
    renderSegments({ facets: undefined });
    expect(screen.getByTestId('artifact-filter-status-live')).toHaveTextContent(/^Live$/);
  });
});
