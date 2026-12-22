// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import type { ChatQueuedMessage, ChatQueueEvent } from '@shared/chat';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueuedMessageList } from './QueuedMessageList';
import { describeReturn, mergeIntoDraft, queuedPreview, queuedSendsPreview } from './queuedMessages';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The queued row, and which of its two controls it offers.
 *
 * "Send now" has to be absent wherever it could not do what it says: with no live reply there
 * is nothing to cut in front of, and on a relayed message it would fire another conversation's
 * words as though the user had written them. Main refuses both as well - these pin the row to
 * the same answer, so the control is never shown leading somewhere it cannot go.
 */
const typed: ChatQueuedMessage = {
  id: 'q1',
  sessionId: 's1',
  text: 'typed ahead',
  queuedAt: '2026-10-05T00:00:00.000Z',
};

const relayed: ChatQueuedMessage = {
  id: 'q2',
  sessionId: 's1',
  text: 'from the other conversation',
  queuedAt: '2026-10-05T00:00:01.000Z',
  relay: { fromSessionId: 'sender', fromTitle: 'Sender', hops: 1 },
};

// jsdom ships no matchMedia, and Joy's colour-scheme provider asks for one on mount.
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

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(props: Partial<Parameters<typeof QueuedMessageList>[0]> = {}): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <CssVarsProvider>
        <QueuedMessageList messages={[typed]} onCancel={() => {}} {...props} />
      </CssVarsProvider>
    );
  });
}

function sendNowButtons(): HTMLElement[] {
  return [...(host?.querySelectorAll('[data-testid="thread-queued-send-now-btn"]') ?? [])] as HTMLElement[];
}

describe('QueuedMessageList send now', () => {
  it('offers it on a message the user typed, while a reply is running', () => {
    const onSendNow = vi.fn();
    mount({ onSendNow, canSendNow: true });

    expect(sendNowButtons()).toHaveLength(1);
    act(() => sendNowButtons()[0]?.click());
    expect(onSendNow).toHaveBeenCalledWith('q1');
  });

  it('leaves it out when no reply is running', () => {
    // The queue is about to drain by itself, so "now" and "wait" mean the same thing.
    mount({ onSendNow: vi.fn(), canSendNow: false });

    expect(sendNowButtons()).toHaveLength(0);
    expect(host?.querySelectorAll('[data-testid="thread-queued-cancel-btn"]')).toHaveLength(1);
  });

  it('never offers it on a relayed message', () => {
    mount({ messages: [relayed, typed], onSendNow: vi.fn(), canSendNow: true });

    // One button for two rows, and it belongs to the user's own.
    expect(sendNowButtons()).toHaveLength(1);
    const rows = [...(host?.querySelectorAll('[data-testid="thread-queued-message"]') ?? [])];
    expect(rows[0]?.querySelector('[data-testid="thread-queued-send-now-btn"]')).toBeNull();
    expect(rows[1]?.querySelector('[data-testid="thread-queued-send-now-btn"]')).not.toBeNull();
  });

  it('leaves it out when the host offers no handler', () => {
    mount({ canSendNow: true });

    expect(sendNowButtons()).toHaveLength(0);
  });

  it('says in words that it stops the reply, and keeps its accessible name', () => {
    mount({ onSendNow: vi.fn(), canSendNow: true });

    const [button] = sendNowButtons();
    expect(button?.textContent).toBe('Stop and send');
    expect(button?.getAttribute('aria-label')).toBe('Stop the reply and send this message now');
    expect(button?.querySelector('svg')).toBeNull();
  });
});

describe('QueuedMessageList hint', () => {
  const hints = () => [...(host?.querySelectorAll('[data-testid="thread-queued-hint"]') ?? [])];
  const automatic: ChatQueuedMessage = {
    id: 'q3',
    sessionId: 's1',
    text: 'fix the checks',
    queuedAt: '2026-10-05T00:00:02.000Z',
    automatic: {
      kind: 'auto-fix',
      prUrl: 'https://github.com/example/project/pull/1',
      prNumber: 1,
      summary: 'Failing checks',
    },
  };

  it('says when a typed message goes in', () => {
    mount({ showHint: true });

    expect(hints().map(hint => hint.textContent)).toEqual(['goes in at the next step, or when the reply ends']);
  });

  it('is off unless the host asks for it, as the child-agent drawer does not', () => {
    mount();

    expect(hints()).toHaveLength(0);
  });

  it('is never on a relayed or automatic row', () => {
    mount({ messages: [relayed, automatic, typed], showHint: true });

    const rows = [...(host?.querySelectorAll('[data-testid="thread-queued-message"]') ?? [])];
    expect(rows.map(row => row.querySelector('[data-testid="thread-queued-hint"]') !== null)).toEqual([
      false,
      false,
      true,
    ]);
  });
});

describe('QueuedMessageList draft bubble', () => {
  const rows = () => [...(host?.querySelectorAll('[data-testid="thread-queued-message"]') ?? [])];
  const labels = () => rows().map(row => row.querySelector('[data-testid="thread-queued-label"]')?.textContent);

  it("draws only the user's own message as a draft bubble", () => {
    mount({ messages: [relayed, typed] });

    expect(rows().map(row => row.getAttribute('data-draft'))).toEqual([null, 'true']);
  });

  it('labels a typed row "Queued" and a relay by its sender, never the other way round', () => {
    mount({ messages: [relayed, typed] });

    expect(labels()).toEqual(['From Sender', 'Queued']);
  });

  it('keeps the label apart from the message text', () => {
    mount();

    const label = rows()[0]?.querySelector('[data-testid="thread-queued-label"]');
    expect(label?.textContent).not.toContain('typed ahead');
  });
});

describe('QueuedMessageList merged sends', () => {
  const merged: ChatQueuedMessage = {
    ...typed,
    text: 'first, long enough to fill the clamp\nthe newest one',
    sends: ['first, long enough to fill the clamp', 'the newest one'],
  };
  const byId = (id: string) => host?.querySelector(`[data-testid="${id}"]`)?.textContent;

  it('shows the newest send apart from the earlier ones, and says they go together', () => {
    mount({ messages: [merged], showHint: true });

    expect(byId('thread-queued-newest')).toBe('the newest one');
    expect(byId('thread-queued-earlier')).toBe('first, long enough to fill the clamp');
    expect(byId('thread-queued-count')).toBe(' \u00b7 2 messages, sent together');
  });

  it('draws a single send whole, with no fold and no count', () => {
    mount();

    expect(byId('thread-queued-newest')).toBeUndefined();
    expect(byId('thread-queued-earlier')).toBeUndefined();
    expect(byId('thread-queued-count')).toBeUndefined();
  });
});

describe('queuedSendsPreview', () => {
  it('is null for a single send', () => {
    expect(queuedSendsPreview(typed)).toBeNull();
    expect(queuedSendsPreview({ ...typed, sends: ['only'] })).toBeNull();
  });

  it('counts the earlier sends once there is more than one, flattened to one line', () => {
    expect(queuedSendsPreview({ ...typed, sends: ['one\n  two', 'three', 'four'] })).toEqual({
      count: 3,
      earlier: '2 earlier: one two \u00b7 three',
      newest: 'four',
    });
  });

  it("keeps the newest send's own line breaks", () => {
    expect(queuedSendsPreview({ ...typed, sends: ['one', 'two\nlines'] })?.newest).toBe('two\nlines');
  });
});

function queued(text: string, id = 'q1'): ChatQueuedMessage {
  return { id, sessionId: 's1', text, queuedAt: '2026-01-01T00:00:00.000Z' };
}

describe('mergeIntoDraft', () => {
  it('fills an empty composer with the returned text', () => {
    expect(mergeIntoDraft('', [queued('hold on')])).toBe('hold on');
    expect(mergeIntoDraft('   \n ', [queued('hold on')])).toBe('hold on');
  });

  // The rule that keeps a cancel from destroying work: two things the user wrote, both kept.
  it('appends rather than replacing what is already being typed', () => {
    expect(mergeIntoDraft('half a thought', [queued('hold on')])).toBe('half a thought\nhold on');
  });

  it('keeps several returned messages in the order they were queued', () => {
    expect(mergeIntoDraft('', [queued('one', 'a'), queued('two', 'b')])).toBe('one\ntwo');
  });

  it('leaves the draft alone when there is nothing to give back', () => {
    expect(mergeIntoDraft('typing', [])).toBe('typing');
    expect(mergeIntoDraft('typing', [queued('   ')])).toBe('typing');
  });
});

describe('describeReturn', () => {
  const event = (reason: NonNullable<ChatQueueEvent['returned']>['reason'], count = 1, detail?: string) => ({
    messages: Array.from({ length: count }, (_, index) => queued(`m${index}`, `q${index}`)),
    reason,
    ...(detail ? { detail } : {}),
  });

  // Cancelling is the user's own doing; the text landing back under their cursor says it all.
  it('says nothing when the user cancelled it themselves', () => {
    expect(describeReturn(event('cancelled'))).toBeNull();
  });

  it('explains a stop, which the user may not connect to their queued message', () => {
    expect(describeReturn(event('stopped'))).toMatch(/stopped the reply.*was not sent.*back in the composer/i);
  });

  it('explains a failed reply', () => {
    expect(describeReturn(event('failed'))).toMatch(/failed.*was not sent/i);
  });

  it('names an expired session rather than a failed reply', () => {
    expect(describeReturn(event('session-expired'))).toMatch(/session expired.*was not sent.*back in the composer/i);
  });

  it('quotes the refusal when the turn itself was refused', () => {
    expect(describeReturn(event('refused', 1, 'Sign in to send a message.'))).toMatch(/Sign in to send a message\./);
  });

  it('agrees in number with what came back', () => {
    expect(describeReturn(event('stopped', 2))).toMatch(/your 2 queued messages were not sent\. They are back/i);
  });

  it('says nothing when nothing came back', () => {
    expect(describeReturn(undefined)).toBeNull();
    expect(describeReturn(event('stopped', 0))).toBeNull();
  });
});

describe('queuedPreview', () => {
  // A pending message grows one line per send, so flattening would run them together.
  it('keeps the line breaks that separate what was typed', () => {
    expect(queuedPreview(queued('first\nsecond'))).toBe('first\nsecond');
  });

  it('clips a pasted wall of text', () => {
    const preview = queuedPreview(queued('x'.repeat(900)));
    expect(preview.endsWith('...')).toBe(true);
    expect(preview.length).toBeLessThan(450);
  });

  // An attachment with no prose is a real turn, so the row still has to say something.
  it('names an attachment-only message', () => {
    expect(queuedPreview(queued(''))).toBe('(attachments only)');
  });
});
