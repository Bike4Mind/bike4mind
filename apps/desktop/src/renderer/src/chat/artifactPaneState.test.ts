// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { ChatArtifact, ChatMessage } from '@shared/chat';
import { openAt, resolveShown, returnFocus } from './artifactPaneState';
import { sessionArtifacts } from './sessionArtifacts';

const artifact = (id: string, identifier = 'page'): ChatArtifact => ({
  id,
  identifier,
  type: 'html',
  title: id,
  content: `<p>${id}</p>`,
  mimeType: 'text/html',
});
const reply = (createdAt: string, artifacts: ChatArtifact[]): ChatMessage => ({
  id: createdAt,
  role: 'assistant',
  content: '',
  createdAt,
  artifacts,
});

const twoVersions = [reply('2026-11-18T10:00:00Z', [artifact('v1')]), reply('2026-11-18T11:00:00Z', [artifact('v2')])];
const reEmitted = [...twoVersions, reply('2026-11-18T12:00:00Z', [artifact('v3')])];
const shownId = (result: ReturnType<typeof resolveShown>) => (result === 'gone' ? 'gone' : result.version.artifact.id);

describe('artifactPaneState', () => {
  it('follows the latest when opened on it, including across a re-emit', () => {
    const state = openAt('s', 'page', 'v2', sessionArtifacts(twoVersions));
    expect(state).toEqual({ sessionId: 's', key: 'page', pinnedId: null });
    expect(shownId(resolveShown(state, sessionArtifacts(twoVersions)))).toBe('v2');
    expect(shownId(resolveShown(state, sessionArtifacts(reEmitted)))).toBe('v3');
  });

  it('stays on a pinned older version when a newer one arrives', () => {
    const state = openAt('s', 'page', 'v1', sessionArtifacts(twoVersions));
    expect(state.pinnedId).toBe('v1');
    const shown = resolveShown(state, sessionArtifacts(reEmitted));
    expect(shownId(shown)).toBe('v1');
    expect(shown !== 'gone' && shown.entry.versions.length).toBe(3);
  });

  it('falls back to the latest when the pinned version was rewound away', () => {
    const state = { sessionId: 's', key: 'page', pinnedId: 'v3' };
    expect(shownId(resolveShown(state, sessionArtifacts(twoVersions)))).toBe('v2');
  });

  it('is gone once the key is no longer in the conversation', () => {
    const state = openAt('s', 'page', 'v1', sessionArtifacts(twoVersions));
    expect(resolveShown(state, sessionArtifacts([reply('2026-11-18T10:00:00Z', [artifact('x', 'other')])]))).toBe(
      'gone'
    );
    expect(resolveShown(state, [])).toBe('gone');
  });
});

describe('returnFocus', () => {
  function page() {
    document.body.innerHTML = '';
    const opener = document.createElement('button');
    const column = document.createElement('div');
    const composer = document.createElement('textarea');
    composer.dataset.testid = 'chat-composer-input';
    column.append(composer);
    document.body.append(opener, column);
    return { opener, column, composer };
  }

  it('focuses the opener while it is still on the page', () => {
    const { opener, column } = page();
    returnFocus(opener, column);
    expect(document.activeElement).toBe(opener);
  });

  it("falls back to the column's composer once the opener has gone, or when there was none", () => {
    const { opener, column, composer } = page();
    opener.remove();
    returnFocus(opener, column);
    expect(document.activeElement).toBe(composer);

    composer.blur();
    returnFocus(null, column);
    expect(document.activeElement).toBe(composer);
  });
});
