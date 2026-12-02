import { describe, it, expect } from 'vitest';
import { Agent } from './AgentModel';

const pendingMessageTextError = (length: number) =>
  new Agent({
    pendingMessages: [
      {
        id: 'p1',
        fromAgentId: 'a2',
        fromAgentName: 'Bob',
        text: 'a'.repeat(length),
        threadId: 't1',
        exchangeNumber: 1,
        createdAt: new Date(),
      },
    ],
  }).validateSync()?.errors['pendingMessages.0.text'];

describe('Agent pendingMessages text', () => {
  it('accepts 2000 characters', () => {
    expect(pendingMessageTextError(2000)).toBeUndefined();
  });

  it('rejects 2001 characters', () => {
    expect(pendingMessageTextError(2001)).toBeDefined();
  });
});
