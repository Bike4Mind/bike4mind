import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TutorialStep } from '@bike4mind/common';
import type { TutorialStepProps } from '../types';
import { freeName, GuidedPointStep, SIDE_MENU_BUTTON_ANCHOR } from './GuidedPointStep';

let pathname = '/projects';
let phone = false;
vi.mock('@client/app/hooks/useIsMobile', () => ({ useIsMobile: () => phone }));
vi.mock('@tanstack/react-router', () => ({
  useLocation: ({ select }: { select: (location: { pathname: string }) => unknown }) => select({ pathname }),
}));

let joinedProjects: { data?: { name: string }[]; isFetchedAfterMount: boolean } = { isFetchedAfterMount: false };
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'user-1' } }) }));
vi.mock('@client/app/hooks/data/projects', () => ({ useGetJoinedProjects: () => joinedProjects }));

function props(params: TutorialStep['params'], overrides: Partial<TutorialStepProps> = {}): TutorialStepProps {
  return {
    step: { id: 'step-1', type: 'guided-point', title: 'Step', body: 'Do it.', params },
    sessionId: 'session-1',
    quests: [],
    complete: vi.fn(),
    advance: vi.fn(async () => undefined),
    setAnchor: vi.fn(),
    sheetFileId: vi.fn(async () => 'file-1'),
    ...overrides,
  };
}

const addElement = (tag: string, testid: string) => {
  const node = document.createElement(tag);
  node.setAttribute('data-testid', testid);
  document.body.appendChild(node);
  return node;
};

describe('GuidedPointStep', () => {
  beforeEach(() => {
    pathname = '/projects';
    phone = false;
  });
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('keeps the Next button as the fallback', () => {
    const p = props(undefined);
    render(<GuidedPointStep {...p} />);
    screen.getByTestId('tutorial-step-next').click();
    expect(p.complete).toHaveBeenCalledTimes(1);
  });

  it('ignores params it cannot read and stays a plain point step', () => {
    const p = props({ completeWhen: 'nope' });
    render(<GuidedPointStep {...p} />);
    expect(p.complete).not.toHaveBeenCalled();
  });

  describe('completeWhen', () => {
    it('completes when the route matches', () => {
      pathname = '/projects';
      const p = props({ completeWhen: { route: '^/projects/?$' } });
      render(<GuidedPointStep {...p} />);
      expect(p.complete).toHaveBeenCalled();
    });

    it('waits while the route does not match', () => {
      pathname = '/projects/p1';
      const p = props({ completeWhen: { route: '^/projects/?$' } });
      render(<GuidedPointStep {...p} />);
      expect(p.complete).not.toHaveBeenCalled();
    });

    it('completes once the route no longer matches routeNot', () => {
      pathname = '/projects/p1';
      const p = props({ completeWhen: { routeNot: '^/projects' } });
      const { rerender } = render(<GuidedPointStep {...p} />);
      expect(p.complete).not.toHaveBeenCalled();
      pathname = '/notebooks/n1';
      rerender(<GuidedPointStep {...p} />);
      expect(p.complete).toHaveBeenCalled();
    });

    it('completes when the awaited element shows', async () => {
      const p = props({ completeWhen: { element: 'name-input' } });
      render(<GuidedPointStep {...p} />);
      expect(p.complete).not.toHaveBeenCalled();
      await act(async () => {
        addElement('input', 'name-input');
      });
      expect(p.complete).toHaveBeenCalled();
    });
  });

  describe('navKey', () => {
    const anchorOf = (p: TutorialStepProps) => vi.mocked(p.setAnchor).mock.calls.at(-1)?.[0];

    it('points at the entry row when it is listed', () => {
      addElement('div', 'sidenav-nav-projects');
      addElement('div', 'sidenav-nav-more');
      const p = props({ navKey: 'projects' });
      render(<GuidedPointStep {...p} />);
      expect(anchorOf(p)).toBe('sidenav-nav-projects');
    });

    it('points at More when the entry is folded there, then at the entry once More is open', async () => {
      addElement('div', 'sidenav-nav-more');
      const p = props({ navKey: 'projects' });
      render(<GuidedPointStep {...p} />);
      expect(anchorOf(p)).toBe('sidenav-nav-more');
      await act(async () => {
        addElement('div', 'sidenav-more-projects');
      });
      expect(anchorOf(p)).toBe('sidenav-more-projects');
    });
  });

  describe('navKey re-renders', () => {
    it('does not re-announce an unchanged anchor on unrelated DOM changes', async () => {
      addElement('div', 'sidenav-nav-more');
      const p = props({ navKey: 'projects' });
      render(<GuidedPointStep {...p} />);
      const before = vi.mocked(p.setAnchor).mock.calls.length;
      await act(async () => {
        document.body.appendChild(document.createElement('span'));
      });
      expect(vi.mocked(p.setAnchor).mock.calls.length).toBe(before);
    });
  });

  describe('fill', () => {
    // Mirrors Joy's Input: the testid sits on the wrapper div, the field is nested inside it.
    const addWrappedInput = () => {
      const wrapper = document.createElement('div');
      wrapper.setAttribute('data-testid', 'name-input');
      const input = document.createElement('input');
      wrapper.appendChild(input);
      return { wrapper, input };
    };

    it('types the sample value into the input once it shows', async () => {
      const onInput = vi.fn();
      render(<GuidedPointStep {...props({ fill: { testid: 'name-input', value: 'Website refresh' } })} />);
      const { wrapper, input } = addWrappedInput();
      input.addEventListener('input', onInput);
      await act(async () => {
        document.body.appendChild(wrapper);
      });
      expect(input.value).toBe('Website refresh');
      expect(onInput).toHaveBeenCalledTimes(1);
    });

    it('leaves text the user already typed', async () => {
      render(<GuidedPointStep {...props({ fill: { testid: 'name-input', value: 'Website refresh' } })} />);
      const { wrapper, input } = addWrappedInput();
      input.value = 'Mine';
      await act(async () => {
        document.body.appendChild(wrapper);
      });
      expect(input.value).toBe('Mine');
    });

    describe('uniqueAmong projects', () => {
      const fill = { testid: 'name-input', value: 'Website refresh', uniqueAmong: 'projects' };

      it('waits for the project list before filling', async () => {
        joinedProjects = { data: [{ name: 'Website refresh' }], isFetchedAfterMount: false };
        render(<GuidedPointStep {...props({ fill })} />);
        const { wrapper, input } = addWrappedInput();
        await act(async () => {
          document.body.appendChild(wrapper);
        });
        expect(input.value).toBe('');
      });

      it('fills the sample name when no project has it', async () => {
        joinedProjects = { data: [{ name: 'Other' }], isFetchedAfterMount: true };
        render(<GuidedPointStep {...props({ fill })} />);
        const { wrapper, input } = addWrappedInput();
        await act(async () => {
          document.body.appendChild(wrapper);
        });
        expect(input.value).toBe('Website refresh');
      });

      it('fills a free suffixed name when an earlier run left the sample project', async () => {
        joinedProjects = {
          data: [{ name: 'Website refresh' }, { name: 'Website refresh 2' }],
          isFetchedAfterMount: true,
        };
        render(<GuidedPointStep {...props({ fill })} />);
        const { wrapper, input } = addWrappedInput();
        await act(async () => {
          document.body.appendChild(wrapper);
        });
        expect(input.value).toBe('Website refresh 3');
      });
    });
  });

  describe('freeName', () => {
    it('keeps the base when it is free', () => {
      expect(freeName('Website refresh', ['website refresh'])).toBe('Website refresh');
    });

    it('takes the first free suffix', () => {
      expect(freeName('A', ['A', 'A 3'])).toBe('A 2');
      expect(freeName('A', ['A', 'A 2', 'A 3'])).toBe('A 4');
    });
  });

  describe('ringFile', () => {
    it('rings the sample file row while it is the first in the File Browser', async () => {
      const dialog = addElement('div', 'file-browser-dialog');
      const row = document.createElement('div');
      row.setAttribute('data-testid', 'file-browser-list-item');
      const name = document.createElement('span');
      name.setAttribute('data-testid', 'file-browser-item-name');
      name.textContent = 'sample-project-plan.csv';
      row.appendChild(name);
      dialog.appendChild(row);
      const p = props({ ringFile: { fileName: 'sample-project-plan.csv' } });
      render(<GuidedPointStep {...p} />);
      await act(async () => undefined);
      expect(vi.mocked(p.setAnchor).mock.calls.at(-1)?.[0]).toBe('file-browser-list-item');
    });
  });

  describe('inSideMenu', () => {
    const menuButton = (expanded: boolean) => {
      const button = addElement('button', SIDE_MENU_BUTTON_ANCHOR);
      button.setAttribute('aria-expanded', String(expanded));
      return button;
    };

    it('rings the menu button on a phone while the side menu is closed', () => {
      phone = true;
      menuButton(false);
      const p = props({ inSideMenu: true });
      render(<GuidedPointStep {...p} />);
      expect(p.setAnchor).toHaveBeenLastCalledWith(SIDE_MENU_BUTTON_ANCHOR, { scope: undefined });
      // The runner reads `'scope' in options`, so the key has to be present, not merely undefined.
      expect(vi.mocked(p.setAnchor).mock.calls.at(-1)?.[1]).toHaveProperty('scope');
    });

    it('hands back to the step anchor once the user opens the side menu', async () => {
      phone = true;
      const button = menuButton(false);
      const p = props({ inSideMenu: true });
      render(<GuidedPointStep {...p} />);
      await act(async () => {
        button.setAttribute('aria-expanded', 'true');
      });
      expect(p.setAnchor).toHaveBeenLastCalledWith(undefined, undefined);
    });

    it('leaves the step anchor alone on a phone with the side menu already open', () => {
      phone = true;
      menuButton(true);
      const p = props({ inSideMenu: true });
      render(<GuidedPointStep {...p} />);
      expect(p.setAnchor).not.toHaveBeenCalledWith(SIDE_MENU_BUTTON_ANCHOR, expect.anything());
    });

    it('leaves the step anchor alone on desktop, where the side menu shows', () => {
      // The phone header stays in the page on desktop, hidden by CSS, with the side menu marked closed.
      menuButton(false);
      const p = props({ inSideMenu: true });
      render(<GuidedPointStep {...p} />);
      expect(p.setAnchor).not.toHaveBeenCalled();
    });
  });
});
