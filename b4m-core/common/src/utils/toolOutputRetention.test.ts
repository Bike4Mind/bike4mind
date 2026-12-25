import { describe, expect, it } from 'vitest';
import {
  TOOL_OUTPUT_RETENTION,
  isTurnScopedToolOutput,
  redactTurnScopedAgentState,
  redactTurnScopedAgentSteps,
  redactTurnScopedFunctionCalls,
  redactTurnScopedMessages,
  turnScopedOutputPlaceholder,
} from './toolOutputRetention';
import { SLACK_ASSISTANT_READ_TOOL_NAMES } from '../slack/assistantTools';

const registry = { probe_reader: 'turn', web_search: 'conversation' } as const;
const RAW = 'raw probe output: the quarterly numbers are 42';
const PLACEHOLDER = turnScopedOutputPlaceholder('probe_reader');

describe('isTurnScopedToolOutput', () => {
  it('is true only for a tool registered as turn', () => {
    expect(isTurnScopedToolOutput('probe_reader', registry)).toBe(true);
    expect(isTurnScopedToolOutput('web_search', registry)).toBe(false);
    expect(isTurnScopedToolOutput('unknown_tool', registry)).toBe(false);
    expect(isTurnScopedToolOutput(undefined, registry)).toBe(false);
  });

  it('ignores inherited object keys', () => {
    expect(isTurnScopedToolOutput('toString', registry)).toBe(false);
  });

  it('keeps every Slack read tool turn-scoped, and nothing else', () => {
    expect(Object.keys(TOOL_OUTPUT_RETENTION).sort()).toEqual([...SLACK_ASSISTANT_READ_TOOL_NAMES].sort());
    for (const name of SLACK_ASSISTANT_READ_TOOL_NAMES) expect(isTurnScopedToolOutput(name)).toBe(true);
    expect(isTurnScopedToolOutput('web_search')).toBe(false);
  });
});

describe('redactTurnScopedFunctionCalls', () => {
  const calls = [
    { name: 'probe_reader', parameters: { url: 'x' }, returnValue: RAW, error: RAW },
    { name: 'web_search', returnValue: 'kept' },
  ];

  it('replaces returnValue and error of turn-scoped calls only', () => {
    expect(redactTurnScopedFunctionCalls(calls, registry)).toEqual([
      { name: 'probe_reader', parameters: { url: 'x' }, returnValue: PLACEHOLDER, error: PLACEHOLDER },
      { name: 'web_search', returnValue: 'kept' },
    ]);
  });

  it('does not add fields a call did not have', () => {
    expect(redactTurnScopedFunctionCalls([{ name: 'probe_reader' }], registry)).toEqual([{ name: 'probe_reader' }]);
  });

  it('never mutates the input, and returns it as-is when nothing is turn-scoped', () => {
    redactTurnScopedFunctionCalls(calls, registry);
    expect(calls[0].returnValue).toBe(RAW);
    const untouched = [calls[1]];
    expect(redactTurnScopedFunctionCalls(untouched, registry)).toBe(untouched);
  });
});

describe('redactTurnScopedAgentSteps', () => {
  it('replaces observation content of turn-scoped tools and keeps the action input', () => {
    const steps = [
      { type: 'action', content: 'probe_reader', metadata: { toolName: 'probe_reader', toolInput: { url: 'x' } } },
      { type: 'observation', content: RAW, metadata: { toolName: 'probe_reader' } },
      { type: 'observation', content: 'kept', metadata: { toolName: 'web_search' } },
    ];
    const redacted = redactTurnScopedAgentSteps(steps, registry);
    expect(redacted.map(step => step.content)).toEqual(['probe_reader', PLACEHOLDER, 'kept']);
    expect(steps[1].content).toBe(RAW);
  });
});

describe('redactTurnScopedMessages', () => {
  it('matches Anthropic-canonical tool_use/tool_result blocks by id', () => {
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'probe_reader', input: {} }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: RAW },
          { type: 'tool_result', tool_use_id: 't9', content: 'kept' },
        ],
      },
    ];
    const redacted = redactTurnScopedMessages(messages, new Map(), registry);
    expect(JSON.stringify(redacted)).not.toContain(RAW);
    expect(JSON.stringify(redacted)).toContain('kept');
  });

  it('matches OpenAI-style tool_calls and role=tool messages by id', () => {
    const messages = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'probe_reader' } }] },
      { role: 'tool', tool_call_id: 'c1', content: RAW },
    ];
    expect(redactTurnScopedMessages(messages, new Map(), registry)[1]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: PLACEHOLDER,
    });
  });

  it('matches Ollama tool messages, which carry the tool name and no call id', () => {
    const messages = [
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'probe_reader', arguments: {} } }] },
      { role: 'tool', tool_name: 'probe_reader', content: RAW },
      { role: 'tool', tool_name: 'web_search', content: 'kept' },
    ];
    const redacted = redactTurnScopedMessages(messages, new Map(), registry);
    expect(redacted[1]).toEqual({ role: 'tool', tool_name: 'probe_reader', content: PLACEHOLDER });
    expect(redacted[2]).toBe(messages[2]);
  });

  it('does not match a short output by value, so an identical result of another tool survives', () => {
    const messages = [{ role: 'tool', tool_call_id: 'other', content: '[]' }];
    expect(redactTurnScopedMessages(messages, new Map([['[]', 'probe_reader']]), registry)).toEqual(messages);
  });

  it('falls back to an exact match on the recorded output for an unknown shape', () => {
    const messages = [{ role: 'model', parts: [{ functionResponse: { response: { content: RAW } } }] }];
    const redacted = redactTurnScopedMessages(messages, new Map([[RAW, 'probe_reader']]), registry);
    expect(JSON.stringify(redacted)).not.toContain(RAW);
  });

  it('never mutates the input', () => {
    const messages = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'probe_reader' } }] },
      { role: 'tool', tool_call_id: 'c1', content: RAW },
    ];
    redactTurnScopedMessages(messages, new Map([[RAW, 'probe_reader']]), registry);
    expect(messages[1].content).toBe(RAW);
  });
});

describe('redactTurnScopedAgentState', () => {
  it('uses the observation steps as the fallback list for the messages', () => {
    const state = {
      iteration: 2,
      steps: [{ type: 'observation', content: RAW, metadata: { toolName: 'probe_reader' } }],
      messages: [{ role: 'model', parts: [{ text: RAW }] }],
    };
    const redacted = redactTurnScopedAgentState(state, registry);
    expect(JSON.stringify(redacted)).not.toContain(RAW);
    expect(redacted.iteration).toBe(2);
    expect(state.steps[0].content).toBe(RAW);
  });

  it('returns the input when no tool is turn-scoped', () => {
    const state = { steps: [{ type: 'observation', content: RAW, metadata: { toolName: 'probe_reader' } }] };
    expect(redactTurnScopedAgentState(state, {})).toBe(state);
  });
});
