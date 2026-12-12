// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { agentDebugFacts, parentChainOf, prLinkOf, shortSessionId } from './agentDebugInfo';
import { agentFixture } from './testUtils';

describe('parentChainOf', () => {
  it('walks up to the orchestrating session, which is not in the roster', () => {
    const child = agentFixture('child', 'working', { parentId: 'root' });
    const grandchild = agentFixture('grandchild', 'working', { parentId: 'child', depth: 2 });
    expect(parentChainOf(grandchild, [child, grandchild])).toEqual(['root', 'child', 'grandchild']);
    expect(parentChainOf(child, [child, grandchild])).toEqual(['root', 'child']);
  });

  it('stops on a loop instead of spinning', () => {
    const a = agentFixture('a', 'working', { parentId: 'b' });
    const b = agentFixture('b', 'working', { parentId: 'a' });
    expect(parentChainOf(a, [a, b])).toEqual(['b', 'a']);
  });
});

describe('prLinkOf', () => {
  it('builds the GitHub URL only when the repo is known', () => {
    expect(prLinkOf({ number: 12, repo: 'owner/repo', state: 'open' })).toBe('https://github.com/owner/repo/pull/12');
    expect(prLinkOf({ number: 12, state: 'open' })).toBeUndefined();
    expect(prLinkOf(undefined)).toBeUndefined();
  });
});

describe('shortSessionId', () => {
  it('keeps the first 8 and last 6 characters of a long id', () => {
    expect(shortSessionId('6751c0ffee1234567890abcd')).toBe('6751c0ff...90abcd');
    expect(shortSessionId('short-id')).toBe('short-id');
  });
});

describe('agentDebugFacts', () => {
  const agent = agentFixture('child', 'working', {
    parentId: 'root',
    title: 'Lake sync retry backoff',
    branch: 'fix/lake-backoff',
    pr: { number: 7, state: 'open' },
    usdCost: 0.5,
    debug: {
      status: 'processing',
      effort: 'high',
      approvalMode: 'ask',
      workingFolder: '/work/lake',
      projectDirectory: '/work',
      messageCount: 4,
    },
  });

  it('collects the place, settings and state of the agent', () => {
    expect(agentDebugFacts(agent, [agent], { presenting: false })).toMatchObject({
      title: 'Lake sync retry backoff',
      parentChain: ['root', 'child'],
      state: 'working',
      status: 'processing',
      effort: 'high',
      approvalMode: 'ask',
      workingFolder: '/work/lake',
      branch: 'fix/lake-backoff',
      pr: '#7',
      messageCount: 4,
      usdCost: 0.5,
    });
  });

  it('leaves the title out in Presenter mode', () => {
    expect(agentDebugFacts(agent, [agent], { presenting: true })).not.toHaveProperty('title');
  });
});
