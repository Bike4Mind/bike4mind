import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AboveComposerSlot, { hasAnyReply } from './AboveComposerSlot';

const useGetSessionQuests = vi.fn();
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetSessionQuests: (...args: unknown[]) => useGetSessionQuests(...args),
}));

const withQuests = (data: object[]) => ({ data: { pages: [{ data }] } });

describe('AboveComposerSlot', () => {
  beforeEach(() => useGetSessionQuests.mockReset());

  it('renders the node once a quest has a reply', () => {
    useGetSessionQuests.mockReturnValue(withQuests([{ id: 'q1', replies: ['hello'] }]));
    render(
      <AboveComposerSlot sessionId="s1">
        <span>extra</span>
      </AboveComposerSlot>
    );
    expect(screen.getByTestId('session-above-composer')).toHaveTextContent('extra');
  });

  it('renders nothing before the first reply', () => {
    useGetSessionQuests.mockReturnValue(withQuests([{ id: 'q1', replies: [] }]));
    render(
      <AboveComposerSlot sessionId="s1">
        <span>extra</span>
      </AboveComposerSlot>
    );
    expect(screen.queryByTestId('session-above-composer')).toBeNull();
  });

  it('renders nothing while the session has no quests loaded', () => {
    useGetSessionQuests.mockReturnValue({ data: undefined });
    render(
      <AboveComposerSlot sessionId="s1">
        <span>extra</span>
      </AboveComposerSlot>
    );
    expect(screen.queryByTestId('session-above-composer')).toBeNull();
  });

  it('renders nothing when unset', () => {
    useGetSessionQuests.mockReturnValue(withQuests([{ id: 'q1', replies: ['hello'] }]));
    const { container } = render(<AboveComposerSlot sessionId="s1" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('hasAnyReply', () => {
  it('counts a legacy single reply', () => {
    expect(hasAnyReply([{ reply: 'hi' }])).toBe(true);
  });
  it('is false for empty replies', () => {
    expect(hasAnyReply([{ reply: null, replies: [] }, {}])).toBe(false);
  });
});
