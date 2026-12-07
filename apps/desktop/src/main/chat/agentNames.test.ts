import type { ChatSessionSummary } from '@shared/chat';
import { PERSONA_NAMES } from '@shared/agentPersona';
import { personasUnder } from '@shared/stagePersonas';
import { describe, expect, it } from 'vitest';
import { sceneNamesOf } from './agentNames';

const summary = (id: string, parentId?: string, overrides: Partial<ChatSessionSummary> = {}): ChatSessionSummary =>
  ({
    id,
    title: `Title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    ...(parentId ? { origin: { parentSessionId: parentId, depth: 1, seedPrompt: `seed ${id}` } } : {}),
    ...overrides,
  }) as ChatSessionSummary;

describe('sceneNamesOf', () => {
  const sessions = [
    summary('root'),
    summary('a', 'root', { createdAt: '2026-01-02T00:00:00.000Z' }),
    summary('b', 'root'),
    summary('c', 'a'),
    summary('gone', 'root', { archived: true }),
    summary('other'),
    summary('d', 'other'),
  ];

  it("names every live agent under a root caller as that root's stage does", () => {
    const names = sceneNamesOf(sessions, 'root');
    const personas = personasUnder(sessions, 'root');
    expect([...names.keys()].sort()).toEqual(['a', 'b', 'c']);
    for (const id of ['a', 'b', 'c']) expect(names.get(id)).toBe(personas.get(id)?.name);
  });

  it("names an agent caller's own agents by the stage of its root", () => {
    expect([...sceneNamesOf(sessions, 'a')]).toEqual([['c', personasUnder(sessions, 'root').get('c')?.name]]);
  });

  it("leaves out another parent's agents", () => {
    expect(sceneNamesOf(sessions, 'root').has('d')).toBe(false);
    expect([...sceneNamesOf(sessions, 'other').keys()]).toEqual(['d']);
  });

  it('repeats a name past 48 agents', () => {
    const many = [summary('root'), ...Array.from({ length: 49 }, (_, index) => summary(`agent-${index}`, 'root'))];
    const names = sceneNamesOf(many, 'root');
    expect(names.size).toBe(49);
    expect(new Set(names.values()).size).toBe(PERSONA_NAMES.length);
  });
});
