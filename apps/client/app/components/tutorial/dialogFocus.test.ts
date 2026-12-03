import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TutorialStep } from '@bike4mind/common';
import { bridgeDialogFocus, dialogInTheWay, stepTargetsDialog, topModalDialog } from './dialogFocus';

const mount = (html: string) => {
  document.body.innerHTML = html;
};

const step = (fields: Partial<TutorialStep>): TutorialStep => ({ id: 's', type: 'point', body: 'b', ...fields });

afterEach(() => {
  document.body.innerHTML = '';
});

describe('topModalDialog', () => {
  it('returns the last open modal dialog', () => {
    mount(`
      <div><div role="dialog" aria-modal="true" data-testid="under"></div></div>
      <div><div role="dialog" aria-modal="true" data-testid="top"></div></div>
    `);
    expect(topModalDialog()?.getAttribute('data-testid')).toBe('top');
  });

  it('skips a modal hidden from assistive tech, such as one kept mounted while closed', () => {
    mount(`
      <div><div role="dialog" aria-modal="true" data-testid="open"></div></div>
      <div aria-hidden="true"><div role="dialog" aria-modal="true" data-testid="closed"></div></div>
    `);
    expect(topModalDialog()?.getAttribute('data-testid')).toBe('open');
  });

  it.each(['MuiDrawer-hidden', 'MuiModal-hidden'])(
    'skips a dialog inside a closed root that has no aria-hidden (%s), though it comes later in the page',
    hiddenClass => {
      mount(`
        <div><div role="dialog" aria-modal="true" data-testid="open"></div></div>
        <div class="${hiddenClass}"><div role="dialog" aria-modal="true" data-testid="closed"></div></div>
      `);
      expect(topModalDialog()?.getAttribute('data-testid')).toBe('open');
    }
  );

  it('ignores the coach card, a non-modal dialog, and a page with neither', () => {
    mount(`
      <div role="dialog" aria-modal="true" data-testid="tutorial-coach-card"></div>
      <div role="dialog" data-testid="popover"></div>
    `);
    expect(topModalDialog()).toBeNull();
  });
});

describe('stepTargetsDialog', () => {
  const page = `
    <button data-testid="project-tab-files"></button>
    <div role="dialog" aria-modal="true" data-testid="dialog">
      <section data-testid="form"><button data-testid="create-project-submit-btn"></button></section>
    </div>
  `;
  const dialog = () => document.querySelector('[data-testid="dialog"]')!;

  it('is true for a step anchored inside the dialog, within its scope', () => {
    mount(page);
    expect(stepTargetsDialog(step({ anchor: 'create-project-submit-btn' }), dialog())).toBe(true);
    expect(
      stepTargetsDialog(step({ anchor: 'create-project-submit-btn', anchorScope: '[data-testid="form"]' }), dialog())
    ).toBe(true);
    expect(
      stepTargetsDialog(
        step({ anchor: 'create-project-submit-btn', anchorScope: '[data-testid="elsewhere"]' }),
        dialog()
      )
    ).toBe(false);
  });

  it('is true for a step whose card avoids something inside the dialog', () => {
    mount(page);
    expect(stepTargetsDialog(step({ avoid: '[data-testid="create-project-submit-btn"]' }), dialog())).toBe(true);
  });

  it('is false for a step anchored on the page behind the dialog, or pointing at nothing', () => {
    mount(page);
    expect(stepTargetsDialog(step({ anchor: 'project-tab-files' }), dialog())).toBe(false);
    expect(stepTargetsDialog(step({ avoid: '[data-testid="project-tab-files"]' }), dialog())).toBe(false);
    expect(stepTargetsDialog(step({}), dialog())).toBe(false);
  });

  it('is false for an avoid selector or anchor scope the browser cannot parse', () => {
    mount(page);
    expect(stepTargetsDialog(step({ avoid: '[data-testid=' }), dialog())).toBe(false);
    expect(
      stepTargetsDialog(step({ anchor: 'create-project-submit-btn', anchorScope: '[data-testid=' }), dialog())
    ).toBe(false);
  });
});

describe('dialogInTheWay', () => {
  const next = step({ anchor: 'project-tab-files' });

  it('is true for a modal dialog the next step does not point into', () => {
    mount(`
      <button data-testid="project-tab-files"></button>
      <div role="dialog" aria-modal="true"></div>
    `);
    expect(dialogInTheWay(next)).toBe(true);
    expect(dialogInTheWay(undefined)).toBe(false);
  });

  it('is false for an open Joy Drawer, which is modal too', () => {
    mount(`
      <button data-testid="project-tab-files"></button>
      <div role="dialog" aria-modal="true" class="MuiDrawer-content"></div>
    `);
    expect(dialogInTheWay(next)).toBe(false);
  });

  it('stays true until a nested dialog the next step points into opens on top', () => {
    mount(`<div role="dialog" aria-modal="true" data-testid="create"></div>`);
    const inNested = step({ anchor: 'file-browser-pick' });
    expect(dialogInTheWay(inNested)).toBe(true);
    document.body.insertAdjacentHTML(
      'beforeend',
      `<div role="dialog" aria-modal="true"><button data-testid="file-browser-pick"></button></div>`
    );
    expect(dialogInTheWay(inNested)).toBe(false);
  });
});

describe('bridgeDialogFocus', () => {
  const card = () => document.querySelector<HTMLElement>('[data-testid="tutorial-coach-card"]');
  const focusOnCard = () => {
    const heard = vi.fn();
    document.addEventListener('focusin', heard);
    card()!.querySelector('button')!.focus();
    document.removeEventListener('focusin', heard);
    return heard;
  };

  it('keeps card focus from the document only while a trapped modal is open', () => {
    mount(`
      <div data-testid="tutorial-coach-card"><button>Next</button></div>
      <div><div role="dialog" aria-modal="true"></div></div>
    `);
    const cleanup = bridgeDialogFocus(card);
    expect(focusOnCard()).toHaveBeenCalled();

    mount(`
      <div data-testid="tutorial-coach-card"><button>Next</button></div>
      <div>
        <div tabindex="0" data-testid="sentinelStart"></div>
        <div role="dialog" aria-modal="true"><button>Create</button></div>
        <div tabindex="0" data-testid="sentinelEnd"></div>
      </div>
    `);
    expect(focusOnCard()).not.toHaveBeenCalled();
    cleanup();
  });

  it('removes its listeners on cleanup', () => {
    mount(`
      <div data-testid="tutorial-coach-card"><button>Next</button><button>Leave</button></div>
      <div>
        <div tabindex="0" data-testid="sentinelStart"></div>
        <div role="dialog" aria-modal="true"><button>Create</button></div>
        <div tabindex="0" data-testid="sentinelEnd"></div>
      </div>
    `);
    bridgeDialogFocus(card)();
    expect(focusOnCard()).toHaveBeenCalled();
    const leave = card()!.querySelectorAll('button')[1];
    leave.focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    leave.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
  });
});
