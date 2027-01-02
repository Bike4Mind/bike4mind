import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { IAgent } from '@bike4mind/common';
import { newSessionAgentIdsFor } from './resolveDispatchAgent';

const agent = (id: string) => ({ id }) as IAgent;

describe('agents of a new notebook', () => {
  it('adds the mentioned agents to the picked ones, once each', () => {
    expect(newSessionAgentIdsFor([agent('a'), agent('b')], [agent('b'), agent('c')], true)).toEqual(['a', 'b', 'c']);
  });

  it('leaves mentions out for an existing notebook, which attaches them itself', () => {
    expect(newSessionAgentIdsFor([agent('a')], [agent('c')], false)).toEqual(['a']);
  });
});

// Source-level, like useSendMessage.hostCreate.test.ts: the hook needs too many providers to render.
describe('useSendMessage - every new-notebook send path carries the mentions', () => {
  const source = readFileSync(resolve(__dirname, 'useSendMessage.ts'), 'utf8');

  it('never creates a notebook with only the picked agents', () => {
    expect(source).not.toMatch(/agentIds: workBenchAgents\.map/);
    // Command handlers, the chat completion path and the optimistic session.
    expect(source.match(/agentIds: newSessionAgentIds,/g)).toHaveLength(3);
    expect(source).toMatch(/generateNewSession\([\s\S]{0,200}newSessionAgentIds,/);
    expect(source).toContain('createDataLakeSession({ agentIds: newSessionAgentIds })');
  });

  it('does not attach mentions to the notebook being left', () => {
    expect(source).toContain(
      'const createsSession = sendCreatesSession(location.pathname, currentSession, currentSessionId);'
    );
    expect(source).toContain('if (!createsSession) await attachAgentsToSession(mentionedAgents);');
  });
});
