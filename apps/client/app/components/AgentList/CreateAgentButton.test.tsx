import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import CreateAgentButton from './CreateAgentButton';

const navigate = vi.fn();

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderButton = (props: React.ComponentProps<typeof CreateAgentButton>) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <CreateAgentButton {...props} />
    </CssVarsProvider>
  );

// jsdom has no layout and does not evaluate media queries, so getComputedStyle cannot tell a
// phone from a desktop; read the authored rules that target the element instead.
const authoredDisplayRules = (el: Element): string[] => {
  const found: string[] = [];
  // Reused jsdom workers can keep global selectors that their selector engine cannot parse.
  const matches = (selector: string) => {
    try {
      return el.matches(selector);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'SyntaxError') return false;
      throw error;
    }
  };
  const visit = (rules: CSSRuleList) => {
    Array.from(rules).forEach(rule => {
      if ('cssRules' in rule && !('selectorText' in rule)) {
        visit((rule as CSSGroupingRule).cssRules);
      } else if ('selectorText' in rule && matches((rule as CSSStyleRule).selectorText)) {
        const display = (rule as CSSStyleRule).style.getPropertyValue('display');
        if (display) found.push(display);
      }
    });
  };
  Array.from(document.styleSheets).forEach(sheet => visit(sheet.cssRules));
  return found;
};

describe('CreateAgentButton', () => {
  it('names the empty-state button for assistive tech', () => {
    renderButton({ variant: 'empty' });
    const button = screen.getByRole('button', { name: 'Create your first agent' });
    // jsdom's name computation reads the hidden label text, so pin the explicit attribute too.
    expect(button.getAttribute('aria-label')).toBe('Create your first agent');
  });

  it('names the header button for assistive tech even though it is icon-only on phones', () => {
    renderButton({ variant: 'header' });
    const button = screen.getByRole('button', { name: 'New Agent' });
    expect(button.getAttribute('aria-label')).toBe('New Agent');
  });

  it('does not hide the empty-state label at the base (phone) breakpoint', () => {
    const style = document.createElement('style');
    style.textContent = '::-moz-selection { color: inherit; }';
    document.head.append(style);
    try {
      renderButton({ variant: 'empty' });
      const label = screen.getByText('Create your first agent');
      expect(authoredDisplayRules(label)).toEqual(['block']);
    } finally {
      style.remove();
    }
  });

  it('keeps the header label hidden at the base (phone) breakpoint', () => {
    renderButton({ variant: 'header' });
    const label = screen.getByText('New Agent');
    expect(authoredDisplayRules(label)).toContain('none');
  });

  it('navigates to the new agent page on click and honours testId', () => {
    renderButton({ variant: 'empty', testId: 'custom-create' });
    fireEvent.click(screen.getByTestId('custom-create'));
    expect(navigate).toHaveBeenCalledWith({ to: '/agents/new' });
  });
});
