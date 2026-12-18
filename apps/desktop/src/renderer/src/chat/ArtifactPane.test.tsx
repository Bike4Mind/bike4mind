// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatArtifact } from '@shared/chat';
import { desktopTheme } from '../theme';
import { ArtifactPane, artifactSubLine } from './ArtifactPane';
import type { ArtifactVersion, SessionArtifact } from './sessionArtifacts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const failWith = vi.hoisted(() => ({ note: undefined as string | undefined }));

vi.mock('./ArtifactCard', async importOriginal => {
  const actual = await importOriginal<typeof import('./ArtifactCard')>();
  return {
    ...actual,
    ArtifactCard: ({ onFailureChange }: { onFailureChange?: (note: string | undefined) => void }) => {
      useEffect(() => onFailureChange?.(failWith.note), [onFailureChange]);
      return <div data-testid="artifact-card-stub" />;
    },
  };
});
vi.mock('./ArtifactPublishControl', () => ({
  ArtifactPublishControl: () => <div data-testid="artifact-publish-stub" />,
}));

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const saved = { status: 'saved' } as ChatArtifact['save'];
const artifact = (id: string, extra: Partial<ChatArtifact> = {}): ChatArtifact => ({
  id,
  type: 'html',
  title: 'Landing page',
  content: `<p>${id}</p>`,
  mimeType: 'text/html',
  save: saved,
  ...extra,
});

function entryOf(artifacts: ChatArtifact[], mirrored = false): SessionArtifact {
  const versions: ArtifactVersion[] = artifacts.map((a, index) => ({
    artifact: a,
    createdAt: `2026-11-18T1${index}:00:00Z`,
    number: index + 1,
    mirrored,
  }));
  const last = versions[versions.length - 1];
  return { key: 'page', artifact: last.artifact, updatedAt: last.createdAt, versions };
}

describe('ArtifactPane', () => {
  let root: Root;
  let host: HTMLElement;

  beforeEach(() => {
    failWith.note = undefined;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  const get = (testId: string) => {
    const found = find(testId);
    if (!found) throw new Error(`no ${testId}`);
    return found;
  };

  function renderPane(entry: SessionArtifact, props: Partial<Parameters<typeof ArtifactPane>[0]> = {}) {
    const conversation = { current: null };
    act(() =>
      root.render(
        <CssVarsProvider theme={desktopTheme}>
          <ArtifactPane
            entry={entry}
            shownId={null}
            conversation={conversation}
            onSelect={() => {}}
            onClose={() => {}}
            {...props}
          />
        </CssVarsProvider>
      )
    );
  }

  it('words the sub line with the version, and just the type for a single one', () => {
    expect(artifactSubLine('html', 2, 2)).toBe('HTML \u00b7 v2 of 2 \u00b7 latest');
    expect(artifactSubLine('html', 1, 2)).toBe('HTML \u00b7 v1 of 2');
    expect(artifactSubLine('react', 1, 1)).toBe('React');
    expect(artifactSubLine('mystery', 1, 1)).toBe('mystery');
  });

  it('shows the latest version as a preview, titled and labelled', () => {
    renderPane(entryOf([artifact('v1'), artifact('v2')]));
    expect(get('artifact-pane').getAttribute('aria-label')).toBe('Artifact: Landing page');
    expect(get('artifact-pane').dataset.artifactId).toBe('v2');
    expect(get('artifact-pane-subline').textContent).toBe('HTML \u00b7 v2 of 2 \u00b7 latest');
    expect(find('artifact-card-stub')).not.toBeNull();
    expect(find('artifact-publish-stub')).not.toBeNull();
  });

  it('opens a source-only type on Code with Preview disabled', () => {
    renderPane(entryOf([artifact('py', { type: 'python', content: 'print(1)' })]));
    expect(find('artifact-card-stub')).toBeNull();
    expect((get('artifact-pane-preview-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(get('artifact-pane-body').textContent).toContain('print(1)');
  });

  it('switches between Preview and Code', () => {
    renderPane(entryOf([artifact('v1')]));
    act(() => get('artifact-pane-code-btn').click());
    expect(find('artifact-card-stub')).toBeNull();
    expect(get('artifact-pane-body').textContent).toContain('<p>v1</p>');
    act(() => get('artifact-pane-preview-btn').click());
    expect(find('artifact-card-stub')).not.toBeNull();
  });

  it('keeps Code across versions of one artifact and opens another artifact on Preview', () => {
    renderPane(entryOf([artifact('v1'), artifact('v2')]));
    act(() => get('artifact-pane-code-btn').click());
    renderPane(entryOf([artifact('v1'), artifact('v2')]), { shownId: 'v1' });
    expect(find('artifact-card-stub')).toBeNull();
    renderPane({ ...entryOf([artifact('other')]), key: 'other-page' });
    expect(find('artifact-card-stub')).not.toBeNull();
  });

  it('forgets Code for an artifact once another one is opened', () => {
    const first = entryOf([artifact('v1')]);
    renderPane(first);
    act(() => get('artifact-pane-code-btn').click());
    renderPane({ ...entryOf([artifact('other')]), key: 'other-page' });
    renderPane(first);
    expect(find('artifact-card-stub')).not.toBeNull();
  });

  it('falls back to Code with the reason and no Share when the drawing fails', () => {
    failWith.note = 'The page could not be shown.';
    renderPane(entryOf([artifact('v1')]));
    expect(get('artifact-pane-error').textContent).toBe('The page could not be shown.');
    expect(get('artifact-pane-error').getAttribute('role')).toBe('alert');
    expect(find('artifact-card-stub')).toBeNull();
    expect((get('artifact-pane-preview-btn') as HTMLButtonElement).disabled).toBe(false);
    expect(find('artifact-publish-stub')).toBeNull();
  });

  it('keeps Preview selectable after a failure, and tries the drawing again on a click', () => {
    failWith.note = 'The page could not be shown.';
    renderPane(entryOf([artifact('v1')]));
    failWith.note = undefined;
    act(() => get('artifact-pane-preview-btn').click());
    expect(find('artifact-card-stub')).not.toBeNull();
    expect(find('artifact-pane-error')).toBeNull();
  });

  it('puts the save line and Share on one footer row', () => {
    renderPane(entryOf([artifact('v1')]));
    const footer = get('artifact-pane-footer');
    expect(footer.contains(get('chat-artifact-save-saved'))).toBe(true);
    expect(footer.contains(get('artifact-publish-stub'))).toBe(true);
  });

  it('offers no Share for a web-mirrored version, and Share whether or not it saved, as the card does', () => {
    renderPane(entryOf([artifact('v1')], true));
    expect(find('artifact-publish-stub')).toBeNull();
    renderPane(entryOf([artifact('v1', { save: undefined })]));
    expect(find('artifact-publish-stub')).not.toBeNull();
    renderPane(entryOf([artifact('v1', { save: { status: 'failed', reason: 'offline' } })]));
    expect(find('artifact-publish-stub')).not.toBeNull();
  });

  it('copies the shown source', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderPane(entryOf([artifact('v1'), artifact('v2')]), { shownId: 'v1' });
    await act(async () => get('artifact-pane-copy-btn').click());
    expect(writeText).toHaveBeenCalledWith('<p>v1</p>');
    expect(get('artifact-pane-copy-btn').getAttribute('aria-label')).toBe('Copied');
  });

  it('lists the versions newest first, the latest marked and the shown one checked', () => {
    renderPane(entryOf([artifact('v1'), artifact('v2'), artifact('v3')]), { shownId: 'v2' });
    expect(get('artifact-pane-version-btn').getAttribute('aria-label')).toBe('Version: v2 of 3');
    act(() => get('artifact-pane-version-btn').click());
    const items = [...document.querySelectorAll<HTMLElement>('[data-testid="artifact-pane-version-item"]')];
    const labels = [...document.querySelectorAll('[data-testid="artifact-pane-version-label"]')];
    expect(labels.map(label => label.textContent)).toEqual(['v3 \u00b7 latest', 'v2', 'v1']);
    expect(items.map(item => item.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false']);
    expect(items.every(item => item.getAttribute('role') === 'menuitemradio')).toBe(true);
  });

  it('selects an older version by id and the latest as null', () => {
    const onSelect = vi.fn();
    renderPane(entryOf([artifact('v1'), artifact('v2')]), { onSelect });
    act(() => get('artifact-pane-version-btn').click());
    const items = () => [...document.querySelectorAll<HTMLElement>('[data-testid="artifact-pane-version-item"]')];
    act(() => items()[1].click());
    expect(onSelect).toHaveBeenLastCalledWith('v1');
    act(() => get('artifact-pane-version-btn').click());
    act(() => items()[0].click());
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it('says an older version is shown, with a way back to the latest', () => {
    const onSelect = vi.fn();
    renderPane(entryOf([artifact('v1'), artifact('v2')]), { shownId: 'v1', onSelect });
    expect(get('artifact-pane-subline').textContent).toBe('HTML \u00b7 v1 of 2');
    expect(get('artifact-pane-older-banner').textContent).toBe(
      'Showing v1. A newer version is in this chat.Show latest'
    );
    expect(get('artifact-pane-older-banner').getAttribute('role')).toBe('status');
    act(() => get('artifact-pane-show-latest-btn').click());
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('keeps focus in the pane after Show latest removes the banner', () => {
    const entry = entryOf([artifact('v1'), artifact('v2')]);
    renderPane(entry, { shownId: 'v1' });
    const link = get('artifact-pane-show-latest-btn');
    link.focus();
    act(() => link.click());
    renderPane(entry, { shownId: null });
    expect(find('artifact-pane-older-banner')).toBeNull();
    expect(get('artifact-pane').contains(document.activeElement)).toBe(true);
  });

  it('has no version button or banner for a single version', () => {
    renderPane(entryOf([artifact('v1')]));
    expect(find('artifact-pane-version-btn')).toBeNull();
    expect(find('artifact-pane-older-banner')).toBeNull();
    expect(get('artifact-pane-subline').textContent).toBe('HTML');
  });

  it('shows the latest when the pinned version is no longer in the chat', () => {
    renderPane(entryOf([artifact('v1'), artifact('v2')]), { shownId: 'gone' });
    expect(get('artifact-pane').dataset.artifactId).toBe('v2');
    expect(find('artifact-pane-older-banner')).toBeNull();
  });

  const escape = (target: HTMLElement) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });

  it('closes on Esc, on the latest version and on an older one', () => {
    const onClose = vi.fn();
    const entry = entryOf([artifact('v1'), artifact('v2')]);
    renderPane(entry, { onClose });
    escape(get('artifact-pane-title'));
    renderPane(entry, { onClose, shownId: 'v1' });
    escape(get('artifact-pane-body'));

    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('lets Esc with the version menu open close only the menu', () => {
    const onClose = vi.fn();
    renderPane(entryOf([artifact('v1'), artifact('v2')]), { onClose });
    act(() => get('artifact-pane-version-btn').click());
    expect(find('artifact-pane-version-menu')).not.toBeNull();

    escape(document.querySelector<HTMLElement>('[data-testid="artifact-pane-version-item"]')!);

    expect(onClose).not.toHaveBeenCalled();
  });

  it('moves focus to the title on a user open only, and reports it did', () => {
    const titleBox = () => get('artifact-pane-title').closest('[tabindex="-1"]');
    renderPane(entryOf([artifact('v1')]));
    expect(document.activeElement).not.toBe(titleBox());

    const onOpenFocused = vi.fn();
    renderPane(entryOf([artifact('v1')]), { focusOnOpen: true, onOpenFocused });
    expect(document.activeElement).toBe(titleBox());
    expect(onOpenFocused).toHaveBeenCalledTimes(1);
  });

  it('covers the conversation with a Back button when there is no room beside it', () => {
    const onClose = vi.fn();
    const column = document.createElement('div');
    column.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 600 }) as DOMRect;
    renderPane(entryOf([artifact('v1')]), { onClose, conversation: { current: column } });

    expect(get('artifact-pane').dataset.cover).toBe('true');
    expect(column.inert).toBe(true);
    expect(find('artifact-pane-resize-handle')).toBeNull();
    act(() => get('artifact-pane-back-btn').click());
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.render(<></>));
    expect(column.inert).toBe(false);
  });

  it('sits beside the conversation, with no Back button, when there is room', () => {
    renderPane(entryOf([artifact('v1')]));
    expect(get('artifact-pane').dataset.cover).toBeUndefined();
    expect(find('artifact-pane-back-btn')).toBeNull();
  });

  it('offers Open in browser for HTML only, and closes on Close', () => {
    const onOpenInBrowser = vi.fn();
    const onClose = vi.fn();
    renderPane(entryOf([artifact('v1')]), { onOpenInBrowser, onClose });
    act(() => get('artifact-pane-open-browser-btn').click());
    expect(onOpenInBrowser).toHaveBeenCalledWith(expect.objectContaining({ id: 'v1' }));
    act(() => get('artifact-pane-close-btn').click());
    expect(onClose).toHaveBeenCalled();
    renderPane(entryOf([artifact('s', { type: 'svg' })]), { onOpenInBrowser });
    expect(find('artifact-pane-open-browser-btn')).toBeNull();
  });
});
