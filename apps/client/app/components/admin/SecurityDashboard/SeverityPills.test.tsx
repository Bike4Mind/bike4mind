import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import {
  countSeverities,
  PRIORITY_LEVELS,
  SEVERITY_LEVELS,
  SeverityPill,
  SeverityPills,
  severityTone,
} from './SeverityPills';

const theme = extendTheme({ ...getThemeConfig() });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={theme}>{children}</CssVarsProvider>
);

describe('severityTone', () => {
  it.each([SEVERITY_LEVELS, PRIORITY_LEVELS])('gives every level of a scale its own tone', (...levels) => {
    expect(levels.map(severityTone)).toEqual(['bad', 'warn', 'info', 'neutral']);
  });

  it('reads an unknown level as neutral, including a name inherited from Object', () => {
    expect(severityTone('informational')).toBe('neutral');
    expect(severityTone('constructor')).toBe('neutral');
  });
});

describe('countSeverities', () => {
  it('counts findings by level', () => {
    expect(countSeverities([{ severity: 'high' }, { severity: 'low' }, { severity: 'high' }])).toEqual({
      high: 2,
      low: 1,
    });
    expect(countSeverities([])).toEqual({});
  });
});

describe('SeverityPill', () => {
  it('names the level alone, or with its count', () => {
    render(
      <>
        <SeverityPill severity="high" />
        <SeverityPill severity="critical" count={1200} data-testid="counted" />
      </>,
      { wrapper }
    );
    expect(screen.getByTestId('security-severity-pill-high')).toHaveTextContent(/^High$/);
    expect(screen.getByTestId('counted')).toHaveTextContent(/^1,200 critical$/);
    expect(screen.getByTestId('counted')).toHaveAttribute('data-tone', 'bad');
  });
});

describe('SeverityPills', () => {
  it('renders one pill per level with findings, most severe first, each in its own tone', () => {
    render(
      <SeverityPills counts={{ low: 9, critical: 1, high: 16, medium: 0 }} levels={SEVERITY_LEVELS} testId="pills" />,
      { wrapper }
    );
    const pills = Array.from(screen.getByTestId('pills').children);
    expect(pills.map(pill => pill.textContent)).toEqual(['1 critical', '16 high', '9 low']);
    expect(pills.map(pill => pill.getAttribute('data-tone'))).toEqual(['bad', 'warn', 'neutral']);
    expect(screen.queryByTestId('pills-medium')).not.toBeInTheDocument();
  });

  it('gives active defense priorities the same pills', () => {
    render(<SeverityPills counts={{ P0: 2, P2: 1 }} levels={PRIORITY_LEVELS} testId="pills" />, { wrapper });
    expect(screen.getByTestId('pills-P0')).toHaveTextContent('2 P0');
    expect(screen.getByTestId('pills-P0')).toHaveAttribute('data-tone', 'bad');
    expect(screen.getByTestId('pills-P2')).toHaveAttribute('data-tone', 'info');
  });

  it('stays quiet text, not a pill, when nothing was found', () => {
    render(<SeverityPills counts={{ critical: 0 }} levels={SEVERITY_LEVELS} testId="pills" />, { wrapper });
    const empty = screen.getByTestId('pills');
    expect(empty).toHaveTextContent(/^None$/);
    expect(empty).not.toHaveAttribute('data-tone');
    expect(empty.querySelector('[data-tone]')).toBeNull();
  });

  it('takes other words for nothing found', () => {
    render(<SeverityPills counts={{}} levels={PRIORITY_LEVELS} emptyLabel="No open findings" testId="pills" />, {
      wrapper,
    });
    expect(screen.getByTestId('pills')).toHaveTextContent(/^No open findings$/);
  });
});
