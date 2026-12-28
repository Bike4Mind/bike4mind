// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionWorktreeRemoval } from '@shared/worktreeRemoval';
import { desktopTheme } from '../theme';
import { BulkDeleteDialog, type BulkDeleteRequest, type BulkDeleteSession } from './BulkDeleteDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

// Joy's modal reads every ancestor's computed style; jsdom has no layout, so the inline style will do.
window.getComputedStyle = ((element: Element) => (element as HTMLElement).style) as typeof getComputedStyle;

let root: Root | undefined;
let host: HTMLElement;
afterEach(async () => {
  await act(async () => root?.unmount());
  host.remove();
});
const query = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const element = (id: string) => {
  const found = query(id);
  if (!found) throw new Error(`Missing ${id}`);
  return found;
};
const worktreeBox = (id: string) => query(`bulk-delete-worktree-checkbox-${id}`)?.querySelector('input') ?? null;

const removal = (overrides: Partial<SessionWorktreeRemoval> = {}): SessionWorktreeRemoval => ({
  path: '/repo/.b4m/worktrees/test',
  branch: 'b4m/test',
  safe: true,
  removable: true,
  reason: null,
  ...overrides,
});

const local = (id: string, overrides: Partial<BulkDeleteSession> = {}): BulkDeleteSession => ({
  id,
  title: `Chat ${id}`,
  webChat: false,
  inspect: false,
  ...overrides,
});

async function mount(
  sessions: BulkDeleteSession[],
  {
    inspections = {},
    selectedInspections = {},
    defaultRemoveWorktree,
    inspectError,
    hiddenCount,
  }: {
    inspections?: Record<string, SessionWorktreeRemoval | null>;
    selectedInspections?: Record<string, SessionWorktreeRemoval | null>;
    defaultRemoveWorktree?: boolean;
    inspectError?: string;
    hiddenCount?: number;
  } = {}
) {
  const onConfirm = vi.fn<(requests: BulkDeleteRequest[]) => void>();
  const onClose = vi.fn();
  const inspect = vi.fn(async (id: string, alsoDeleting?: string[]) => {
    if (inspectError) throw new Error(inspectError);
    return (alsoDeleting ? selectedInspections[id] : inspections[id]) ?? null;
  });
  (window as unknown as { b4m: unknown }).b4m = { chat: { inspectWorktreeRemoval: inspect } };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider theme={desktopTheme}>
        <BulkDeleteDialog
          sessions={sessions}
          defaultRemoveWorktree={defaultRemoveWorktree}
          hiddenCount={hiddenCount}
          onConfirm={onConfirm}
          onClose={onClose}
        />
      </CssVarsProvider>
    )
  );
  return { onConfirm, onClose, inspect };
}

describe('BulkDeleteDialog', () => {
  it('says Delete for local chats, with a solid danger confirm', async () => {
    const { onConfirm, inspect } = await mount([local('a'), local('b')]);
    expect(element('bulk-delete-dialog').getAttribute('role')).toBe('alertdialog');
    expect(element('bulk-delete-dialog').textContent).toContain('Delete 2 chats?');
    expect(element('bulk-delete-message').textContent).toBe('This permanently deletes the chats.');
    const confirm = element('bulk-delete-confirm-btn');
    expect(confirm.textContent).toBe('Delete 2');
    expect(confirm.className).toContain('variantSolid');
    expect(confirm.className).toContain('colorDanger');
    expect(inspect).not.toHaveBeenCalled();

    await act(async () => confirm.click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith([
      { id: 'a', removeWorktree: false },
      { id: 'b', removeWorktree: false },
    ]);
  });

  it('says Remove when every selected chat is a web chat', async () => {
    await mount([local('a', { webChat: true }), local('b', { webChat: true }), local('c', { webChat: true })]);
    expect(element('bulk-delete-dialog').textContent).toContain('Remove 3 chats?');
    expect(element('bulk-delete-message').textContent).toBe(
      "Removes them from this computer. Web chats stay on Bike4Mind web. They won't come back on the next sync."
    );
    expect(element('bulk-delete-confirm-btn').textContent).toBe('Remove 3');
  });

  it('names both effects with counts when local and web chats are mixed', async () => {
    await mount([local('a'), local('b', { webChat: true }), local('c')]);
    expect(element('bulk-delete-dialog').textContent).toContain('Delete 3 chats?');
    expect(element('bulk-delete-message').textContent).toBe(
      "This permanently deletes 2 local chats. 1 web chat is only removed from this computer: it stays on Bike4Mind web and won't come back on the next sync."
    );
    expect(element('bulk-delete-confirm-btn').textContent).toBe('Delete 3');
  });

  it('pluralises the mixed wording for one local chat and several web chats', async () => {
    await mount([local('a'), local('b', { webChat: true }), local('c', { webChat: true })]);
    expect(element('bulk-delete-message').textContent).toBe(
      "This permanently deletes 1 local chat. 2 web chats are only removed from this computer: they stay on Bike4Mind web and won't come back on the next sync."
    );
  });

  it('offers worktree removal per inspected session, seeded on, and sends each choice', async () => {
    const { onConfirm, inspect } = await mount(
      [local('a', { inspect: true }), local('b', { inspect: true }), local('c', { inspect: true }), local('remote')],
      {
        inspections: {
          a: removal(),
          b: removal({ path: '/repo/.b4m/worktrees/b', safe: false, reason: 'Has uncommitted changes' }),
          c: removal({ removable: false, reason: 'Used by another chat' }),
        },
      }
    );
    expect(inspect.mock.calls).toEqual([['a'], ['b'], ['c'], ['c', ['a', 'b']]]);
    expect(worktreeBox('a')?.checked).toBe(true);
    expect(worktreeBox('b')?.checked).toBe(false);
    expect(worktreeBox('c')).toBeNull();
    expect(worktreeBox('remote')).toBeNull();
    expect(element('bulk-delete-worktree-checkbox-a').textContent).toBe('Remove worktree and branch for Chat a');
    await act(async () => worktreeBox('b')?.click());
    expect(element('bulk-delete-worktree-note-b').className).toContain('colorWarning');

    await act(async () => worktreeBox('a')?.click());
    expect(worktreeBox('a')?.checked).toBe(false);
    await act(async () => element('bulk-delete-confirm-btn').click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith([
      { id: 'a', removeWorktree: false },
      { id: 'b', removeWorktree: true, allowDiscard: true },
      { id: 'c', removeWorktree: false },
      { id: 'remote', removeWorktree: false },
    ]);
  });

  it.each([true, false])('offers a shared worktree only once and checks it by default when safe=%s', async safe => {
    const shared = removal({ safe: false, removable: false, reason: 'Used by another conversation' });
    const { onConfirm, inspect } = await mount([local('a', { inspect: true }), local('b', { inspect: true })], {
      inspections: { a: shared, b: shared },
      selectedInspections: { a: removal({ safe }), b: removal({ safe }) },
    });
    expect(inspect).toHaveBeenCalledWith('a', ['b']);
    expect(inspect).toHaveBeenCalledWith('b', ['a']);
    expect(worktreeBox('a')?.checked).toBe(safe);
    expect(worktreeBox('b')).toBeNull();

    await act(async () => element('bulk-delete-confirm-btn').click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith([
      { id: 'a', removeWorktree: safe },
      { id: 'b', removeWorktree: false },
    ]);
  });

  it('leaves the worktree boxes off when the default keeps worktrees', async () => {
    const { onConfirm } = await mount([local('a', { inspect: true })], {
      inspections: { a: removal() },
      defaultRemoveWorktree: false,
    });
    expect(worktreeBox('a')?.checked).toBe(false);
    await act(async () => element('bulk-delete-confirm-btn').click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith([{ id: 'a', removeWorktree: false }]);
  });

  it('shows an inspection error and still deletes with worktrees kept', async () => {
    const { onConfirm } = await mount([local('a', { inspect: true })], { inspectError: 'main process gone' });
    expect(element('bulk-delete-error').textContent).toBe('main process gone');
    expect(element('bulk-delete-confirm-btn').hasAttribute('disabled')).toBe(false);
    await act(async () => element('bulk-delete-confirm-btn').click());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith([{ id: 'a', removeWorktree: false }]);
  });

  it('says how many of the chats the list is not showing', async () => {
    await mount([local('a'), local('b'), local('c')], { hiddenCount: 2 });
    expect(element('bulk-delete-hidden-note').textContent).toBe(
      '2 of these chats are not shown in the list right now.'
    );
  });

  it('says so when none of the chats are shown', async () => {
    await mount([local('a'), local('b')], { hiddenCount: 2 });
    expect(element('bulk-delete-hidden-note').textContent).toBe('None of these chats are shown in the list right now.');
  });

  it('uses singular copy for one web chat', async () => {
    await mount([local('a', { webChat: true })]);
    expect(element('bulk-delete-dialog').textContent).toContain('Remove 1 chat?');
    expect(element('bulk-delete-message').textContent).toBe(
      "Removes it from this computer. The web chat stays on Bike4Mind web. It won't come back on the next sync."
    );
  });
  it('puts the confirm first and a plain Cancel after it, in a non-reversed row', async () => {
    await mount([local('a'), local('b')]);
    const confirm = element('bulk-delete-confirm-btn');
    const cancel = element('bulk-delete-cancel-btn');
    expect(confirm.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // jsdom does not compute flex-direction, so read the emotion rule for the actions row.
    const actionsClass = [...(confirm.parentElement as HTMLElement).classList].find(name => name.startsWith('css-'));
    const rules = [...document.querySelectorAll('style')]
      .map(style => style.textContent ?? '')
      .join('')
      .split('}')
      .filter(rule => actionsClass && rule.includes(`.${actionsClass}{`));
    expect(rules.join('')).toContain('flex-direction:row;');
    expect(rules.join('')).not.toContain('row-reverse');
    expect(cancel.className).toContain('variantPlain');
  });
});
