// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillsController } from '../useSkills';
import { chatBackedHostBridge } from '../../__fixtures__/chatBackedHostBridge';
import { ReplyBox } from './AgentPeekDrawer';
import { createThemedMount, el, query, typeInto } from './testUtils';

const chat = {
  onStreamEvent: vi.fn(() => () => undefined),
  onQueueChanged: vi.fn(() => () => undefined),
  onAttachmentUploadProgress: vi.fn(() => () => undefined),
  getQueuedMessages: vi.fn(async () => []),
  sendMessage: vi.fn(),
};
const themed = createThemedMount();
const refresh = vi.fn(async () => undefined);

const controller = (): SkillsController => ({
  skills: [
    { name: 'hyperframes', description: 'Motion graphics', source: 'global', filePath: '/s/hyperframes/SKILL.md' },
    { name: 'review', description: 'Review a change', source: 'global', filePath: '/s/review/SKILL.md' },
  ],
  projectDirectory: null,
  untrustedProject: null,
  unavailable: false,
  refresh,
  trustProject: vi.fn(async () => undefined),
});

const renderBox = (skills?: SkillsController) =>
  themed.render(
    <ReplyBox
      agentId="s1"
      hostId="local"
      canAttach={false}
      actionButton={null}
      onSent={() => undefined}
      skills={skills}
    />
  );

const input = () => el('orchestrator-peek-reply-input') as HTMLTextAreaElement;
const press = (key: string) =>
  act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  chat.sendMessage.mockResolvedValue({ ok: true, messageId: 'x' });
  (window as unknown as { b4m: unknown }).b4m = { host: chatBackedHostBridge(), chat };
});

afterEach(() => {
  themed.unmount();
});

describe('ReplyBox skill picker', () => {
  it('opens on a slash, filters as typing continues, and closes on Escape', async () => {
    await renderBox(controller());
    expect(query('skill-picker')).toBeNull();
    await typeInto(input(), '/');
    expect(query('skill-picker')).not.toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
    await typeInto(input(), '/hyper');
    expect(document.body.textContent).toContain('hyperframes');
    expect(document.body.textContent).not.toContain('Review a change');
    await press('Escape');
    expect(query('skill-picker')).toBeNull();
  });

  it('inserts the picked skill on Enter without sending, then sends the expanded line as typed', async () => {
    await renderBox(controller());
    await typeInto(input(), '/hyper');
    await press('Enter');
    expect(chat.sendMessage).not.toHaveBeenCalled();
    expect(input().value).toBe('/hyperframes ');
    await typeInto(input(), '/hyperframes tighten the intro');
    await press('Enter');
    expect(chat.sendMessage).toHaveBeenCalledWith({
      sessionId: 's1',
      text: '/hyperframes tighten the intro',
      typedText: '/hyperframes tighten the intro',
    });
  });

  it('closes the picker on Escape without stopping a running turn', async () => {
    const stop = vi.fn();
    await themed.render(
      <ReplyBox
        agentId="s1"
        hostId="local"
        canAttach={false}
        actionButton={null}
        onSent={() => undefined}
        skills={controller()}
        stopTurn={{ streaming: true, stop }}
      />
    );
    await typeInto(input(), '/');
    expect(query('skill-picker')).not.toBeNull();
    await press('Escape');
    expect(query('skill-picker')).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    await press('Escape');
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('leaves a slash as an ordinary character when the box has no skills', async () => {
    await renderBox();
    await typeInto(input(), '/hyper');
    expect(query('skill-picker')).toBeNull();
    await press('Enter');
    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
  });
});
