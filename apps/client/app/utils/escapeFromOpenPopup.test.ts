import { describe, expect, it } from 'vitest';
import { isEscapeFromOpenListbox } from './escapeFromOpenPopup';

const keyDownOn = (html: string, selector: string) => {
  document.body.innerHTML = html;
  return { target: document.querySelector(selector) };
};

describe('isEscapeFromOpenListbox', () => {
  it('matches an open Select or Autocomplete trigger', () => {
    expect(isEscapeFromOpenListbox(keyDownOn('<button role="combobox" aria-expanded="true"></button>', 'button'))).toBe(
      true
    );
  });

  it('ignores a closed Select trigger', () => {
    expect(
      isEscapeFromOpenListbox(keyDownOn('<button role="combobox" aria-expanded="false"></button>', 'button'))
    ).toBe(false);
  });

  it('matches an open MenuButton and focus inside a menu or listbox', () => {
    expect(
      isEscapeFromOpenListbox(keyDownOn('<button aria-haspopup="menu" aria-expanded="true"></button>', 'button'))
    ).toBe(true);
    expect(isEscapeFromOpenListbox(keyDownOn('<ul role="menu"><li role="menuitem"></li></ul>', 'li'))).toBe(true);
    expect(isEscapeFromOpenListbox(keyDownOn('<ul role="listbox"><li role="option"></li></ul>', 'li'))).toBe(true);
  });

  it('ignores an expanded disclosure toggle and its ancestors', () => {
    expect(isEscapeFromOpenListbox(keyDownOn('<button aria-expanded="true"></button>', 'button'))).toBe(false);
    expect(isEscapeFromOpenListbox(keyDownOn('<div aria-expanded="true"><input /></div>', 'input'))).toBe(false);
  });

  it('ignores events without an element target', () => {
    expect(isEscapeFromOpenListbox(null)).toBe(false);
    expect(isEscapeFromOpenListbox({ target: null })).toBe(false);
  });
});
