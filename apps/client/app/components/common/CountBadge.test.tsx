import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import AgentsCountBadge from './AgentsCountBadge';
import CountBadge from './CountBadge';

const appTheme = extendTheme({ ...getThemeConfig() });
const styleIn = (mode: 'light' | 'dark', badge: React.ReactElement) => {
  render(
    <CssVarsProvider theme={appTheme} defaultMode={mode} modeStorageKey={`count-badge-test-${mode}`}>
      {badge}
    </CssVarsProvider>
  );
  return getComputedStyle(screen.getByText('3'));
};

const BRIGHT = 'rgb(31, 184, 75)';
const DARK = 'rgb(22, 114, 48)';
const FILL = 'rgba(31, 184, 75, 0.15)';

describe.each([
  ['CountBadge', <CountBadge key="c" count={3} prefix="" />],
  ['AgentsCountBadge', <AgentsCountBadge key="a" count={3} />],
])('%s default colour', (_name, badge) => {
  // green[800] text on its own 15% fill is about 2.2:1 on a light surface.
  it('uses green[950] text on the green[800] fill in light mode', () => {
    const style = styleIn('light', badge);
    expect(style.color).toBe(DARK);
    expect(style.backgroundColor).toBe(FILL);
  });

  it('keeps green[800] text in dark mode', () => {
    const style = styleIn('dark', badge);
    expect(style.color).toBe(BRIGHT);
    expect(style.backgroundColor).toBe(FILL);
  });
});

describe.each(['light', 'dark'] as const)('an explicit badge colour in %s mode', mode => {
  it.each([
    ['CountBadge', <CountBadge key="c" count={3} prefix="" color="#123456" />],
    ['AgentsCountBadge', <AgentsCountBadge key="a" count={3} color="#123456" />],
  ])('wins on %s for both text and fill', (_name, badge) => {
    const style = styleIn(mode, badge);
    expect(style.color).toBe('rgb(18, 52, 86)');
    expect(style.backgroundColor).toBe('rgba(18, 52, 86, 0.15)');
  });
});
