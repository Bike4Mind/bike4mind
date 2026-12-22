// @vitest-environment jsdom
import { CssVarsProvider } from '@mui/joy/styles';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ChatMessage, ChatModelOption } from '@shared/chat';
import { afterEach, describe, expect, it } from 'vitest';
import { MessageThread } from './MessageThread';
import { BUILT_IN_MODEL_SOURCES, modelSwitches, type ModelSource, type PlaceContext } from './modelSources';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const at = '2026-01-01T00:00:00.000Z';
const prompt = (id: string): ChatMessage => ({ id, role: 'user', content: 'Hi', createdAt: at });
const automatic = (id: string): ChatMessage => ({
  ...prompt(id),
  content: 'Command finished',
  automatic: { kind: 'background-exit', processIds: ['p1'], summary: 'Command finished' },
});
const notice = (id: string): ChatMessage => ({ ...prompt(id), content: 'Note', system: true });
const reply = (id: string, model?: string): ChatMessage => ({
  id,
  role: 'assistant',
  content: 'Hello',
  createdAt: at,
  ...(model ? { model } : {}),
});

const models: ChatModelOption[] = [
  { id: 'claude-sonnet', name: 'Claude Sonnet', backend: 'anthropic' },
  { id: 'bedrock.claude-sonnet', name: 'Claude Sonnet', backend: 'bedrock' },
  { id: 'gpt-5', name: 'GPT-5', backend: 'openai' },
  { id: 'local:ollama:qwen3:8b', name: 'qwen3:8b' },
  { id: 'local:srv-abc123:llama3', name: 'llama3', server: { id: 'abc123', name: 'gpu box' } },
];
const context: PlaceContext = { models, servers: [{ id: 'abc123', name: 'gpu box' }] };
const switches = (messages: ChatMessage[], current: string | null) =>
  modelSwitches(messages, current ? { model: current } : null, BUILT_IN_MODEL_SOURCES, context);
const labels = (result: ReturnType<typeof switches>) =>
  Object.fromEntries([...result.before].map(([id, change]) => [id, change.label]));

describe('modelSwitches', () => {
  it('draws nothing for a conversation that stayed on one model', () => {
    const result = switches([prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), reply('a2', 'gpt-5')], 'gpt-5');
    expect(result.before.size).toBe(0);
    expect(result.pending).toBeNull();
  });

  it('puts the switch before the first prompt after the last reply on the old model', () => {
    const result = switches(
      [prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), prompt('u3'), reply('a2', 'local:ollama:qwen3:8b')],
      'local:ollama:qwen3:8b'
    );
    expect(labels(result)).toEqual({ u2: 'Switched to qwen3:8b \u00b7 This computer' });
    expect(result.pending).toBeNull();
  });

  it('names a saved server, and says Hosted for a hosted model', () => {
    const result = switches(
      [prompt('u1'), reply('a1', 'local:srv-abc123:llama3'), prompt('u2'), reply('a2', 'claude-sonnet')],
      'claude-sonnet'
    );
    expect(labels(result)).toEqual({ u2: 'Switched to Claude Sonnet \u00b7 Hosted' });
    const back = switches(
      [prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), reply('a2', 'local:srv-abc123:llama3')],
      null
    );
    expect(labels(back)).toEqual({ u2: 'Switched to llama3 \u00b7 gpu box' });
  });

  it('names a local model the catalog no longer lists by its model, not its stored id', () => {
    const result = switches(
      [prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), reply('a2', 'local:ollama:removed:7b')],
      'local:srv-abc123:retired'
    );
    expect(labels(result)).toEqual({ u2: 'Switched to removed:7b \u00b7 This computer' });
    expect(result.pending?.label).toBe('Switched to retired \u00b7 gpu box');
  });

  it('draws a switch between two machines running a model of the same name', () => {
    const result = switches(
      [prompt('u1'), reply('a1', 'local:ollama:llama3'), prompt('u2'), reply('a2', 'local:srv-abc123:llama3')],
      null
    );
    expect(labels(result)).toEqual({ u2: 'Switched to llama3 \u00b7 gpu box' });
  });

  it('treats route twins of one model as the same model', () => {
    const result = switches(
      [prompt('u1'), reply('a1', 'claude-sonnet'), prompt('u2'), reply('a2', 'bedrock.claude-sonnet')],
      'claude-sonnet'
    );
    expect(result.before.size).toBe(0);
    expect(result.pending).toBeNull();
  });

  it('draws a switch not yet sent at the end, and one sent but unanswered before its prompt', () => {
    const history = [prompt('u1'), reply('a1', 'gpt-5')];
    expect(switches(history, 'claude-sonnet').pending?.label).toBe('Switched to Claude Sonnet \u00b7 Hosted');
    const sent = switches([...history, prompt('u2')], 'claude-sonnet');
    expect(sent.pending).toBeNull();
    expect(labels(sent)).toEqual({ u2: 'Switched to Claude Sonnet \u00b7 Hosted' });
  });

  it('skips replies that record no model, and says nothing before the first reply', () => {
    expect(switches([prompt('u1')], 'gpt-5').pending).toBeNull();
    const result = switches([prompt('u1'), reply('a1'), prompt('u2'), reply('a2', 'gpt-5')], 'gpt-5');
    expect(result.before.size).toBe(0);
  });

  it('counts a reply that records no model as having answered its prompt', () => {
    // A failed or older reply with no model: a switch made after it belongs to the next prompt.
    const failed = [prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), reply('a2')];
    const pending = switches(failed, 'claude-sonnet');
    expect(pending.before.size).toBe(0);
    expect(pending.pending?.label).toBe('Switched to Claude Sonnet \u00b7 Hosted');
    const answered = switches([...failed, prompt('u3'), reply('a3', 'claude-sonnet')], 'claude-sonnet');
    expect(labels(answered)).toEqual({ u3: 'Switched to Claude Sonnet \u00b7 Hosted' });
  });

  it('keeps a switch made while a reply streams below the prompt that reply answers', () => {
    // The streaming reply is stamped with its model at `start`.
    const result = switches([prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), reply('a2', 'gpt-5')], 'claude-sonnet');
    expect(result.before.size).toBe(0);
    expect(result.pending?.label).toBe('Switched to Claude Sonnet \u00b7 Hosted');
  });

  it('marks a switch whose first turn was automatic before the row that started it', () => {
    const answered = switches(
      [prompt('u1'), reply('a1', 'gpt-5'), automatic('x1'), reply('a2', 'claude-sonnet')],
      null
    );
    expect(labels(answered)).toEqual({ x1: 'Switched to Claude Sonnet \u00b7 Hosted' });
    const running = switches([prompt('u1'), reply('a1', 'gpt-5'), automatic('x1')], 'claude-sonnet');
    expect(running.pending).toBeNull();
    expect(labels(running)).toEqual({ x1: 'Switched to Claude Sonnet \u00b7 Hosted' });
    // A typed prompt still wins over an automatic row in the same gap.
    const typed = switches(
      [prompt('u1'), reply('a1', 'gpt-5'), automatic('x1'), prompt('u2'), reply('a2', 'claude-sonnet')],
      null
    );
    expect(labels(typed)).toEqual({ u2: 'Switched to Claude Sonnet \u00b7 Hosted' });
  });

  it('falls back to a notice for an answered switch, but keeps an unsent one at the end', () => {
    const answered = switches([prompt('u1'), reply('a1', 'gpt-5'), notice('n1'), reply('a2', 'claude-sonnet')], null);
    expect(labels(answered)).toEqual({ n1: 'Switched to Claude Sonnet \u00b7 Hosted' });
    const unsent = switches([prompt('u1'), reply('a1', 'gpt-5'), notice('n1')], 'claude-sonnet');
    expect(unsent.before.size).toBe(0);
    expect(unsent.pending?.label).toBe('Switched to Claude Sonnet \u00b7 Hosted');
  });

  it('lets a source that owns a stamp name the place, ahead of the built-ins', () => {
    const engine: ModelSource = {
      id: 'engine',
      filter: { key: 'engine', label: 'Engine' },
      useGroups: () => [],
      placeOf: stamp =>
        stamp.model === 'engine-large'
          ? { key: 'engine', modelName: 'Engine Large', where: 'Engine', icon: null }
          : null,
    };
    const result = modelSwitches(
      [prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), reply('a2', 'engine-large')],
      null,
      [engine, ...BUILT_IN_MODEL_SOURCES],
      context
    );
    expect(labels(result)).toEqual({ u2: 'Switched to Engine Large \u00b7 Engine' });
  });
});

describe('MessageThread model switch divider', () => {
  let container: HTMLDivElement | null = null;
  afterEach(() => container?.remove());

  it('draws a separator before the prompt after a switch, and one at the end while unsent', () => {
    Element.prototype.scrollIntoView = () => {};
    container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const messages = [prompt('u1'), reply('a1', 'gpt-5'), prompt('u2'), reply('a2', 'claude-sonnet')];
    act(() =>
      root.render(
        <CssVarsProvider>
          <MessageThread
            messages={messages}
            sessionId="s1"
            streaming={false}
            onRespond={() => {}}
            modelSwitches={switches(messages, 'local:ollama:qwen3:8b')}
          />
        </CssVarsProvider>
      )
    );
    const dividers = Array.from(container.querySelectorAll('[data-testid="chat-model-switch"]'));
    expect(dividers.map(node => node.getAttribute('aria-label'))).toEqual([
      'Switched to Claude Sonnet \u00b7 Hosted',
      'Switched to qwen3:8b \u00b7 This computer',
    ]);
    expect(dividers.every(node => node.getAttribute('role') === 'separator')).toBe(true);
    // The first sits right above the second prompt.
    const text = container.textContent ?? '';
    expect(text.indexOf('Switched to Claude Sonnet')).toBeLessThan(text.lastIndexOf('Hi'));
    act(() => root.unmount());
  });

  it('draws the separator above the reply when the report that started it folds into the child cards', () => {
    Element.prototype.scrollIntoView = () => {};
    container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    // r1 started the turn on the new model; a later report r2 folds r1 under the cards drawn at r2.
    const report = (id: string): ChatMessage => ({ ...notice(id), reportedChildId: 'child-1' });
    const messages = [prompt('u1'), reply('a1', 'gpt-5'), report('r1'), reply('a2', 'claude-sonnet'), report('r2')];
    const result = switches(messages, 'claude-sonnet');
    expect(labels(result)).toEqual({ r1: 'Switched to Claude Sonnet \u00b7 Hosted' });
    act(() =>
      root.render(
        <CssVarsProvider>
          <MessageThread
            messages={messages}
            sessionId="s1"
            streaming={false}
            onRespond={() => {}}
            modelSwitches={result}
          />
        </CssVarsProvider>
      )
    );
    const dividers = container.querySelectorAll('[data-testid="chat-model-switch"]');
    expect(dividers).toHaveLength(1);
    const replies = container.querySelectorAll('[data-testid="chat-message-assistant"]');
    const second = replies[replies.length - 1];
    expect(second).toBeDefined();
    // The divider comes after the first reply and before the second.
    expect(dividers[0].compareDocumentPosition(replies[0]) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(dividers[0].compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => root.unmount());
  });

  it('draws the separator above an automatic turn that started on the new model', () => {
    Element.prototype.scrollIntoView = () => {};
    container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const messages = [prompt('u1'), reply('a1', 'gpt-5'), automatic('x1'), reply('a2', 'claude-sonnet')];
    act(() =>
      root.render(
        <CssVarsProvider>
          <MessageThread
            messages={messages}
            sessionId="s1"
            streaming={false}
            onRespond={() => {}}
            modelSwitches={switches(messages, 'claude-sonnet')}
          />
        </CssVarsProvider>
      )
    );
    const text = container.textContent ?? '';
    const divider = text.indexOf('Switched to Claude Sonnet');
    expect(divider).toBeGreaterThan(text.indexOf('Hello'));
    expect(divider).toBeLessThan(text.indexOf('Command finished'));
    act(() => root.unmount());
  });
});
