import { describe, expect, it } from 'vitest';
import type { PendingDecision } from '@shared/pendingDecisions';
import { byUrgency, foldPath, rosterRankOf, viaLine, type UrgencyRank } from './decisionTree';
import type { AgentView } from './roster';

const agent = (id: string, depth: number, updatedAt: string): AgentView => ({
  id,
  title: `Agent ${id}`,
  parentId: 'root',
  depth,
  seedPrompt: '',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt,
  model: 'm',
  state: 'needs-you',
});

const failed = (sessionId: string): PendingDecision => ({
  kind: 'error',
  sessionId,
  decisionId: `error:r-${sessionId}`,
  messageId: `r-${sessionId}`,
  error: 'boom',
});

describe('byUrgency', () => {
  const ranks: Record<string, UrgencyRank> = {
    deepOld: { depth: 3, waitingSince: '2026-10-01T00:00:00.000Z' },
    shallowNew: { depth: 1, waitingSince: '2026-10-03T00:00:00.000Z' },
    shallowOld: { depth: 1, waitingSince: '2026-10-01T00:00:00.000Z' },
    midNew: { depth: 2, waitingSince: '2026-10-02T00:00:00.000Z' },
  };

  it('puts the shallowest first, then the longest waiting', () => {
    expect(byUrgency(['deepOld', 'shallowNew', 'midNew', 'shallowOld'], id => ranks[id])).toEqual([
      'shallowOld',
      'shallowNew',
      'midNew',
      'deepOld',
    ]);
  });

  it('keeps input order on a tie and puts unranked items last', () => {
    const tie = { depth: 1, waitingSince: '2026-10-01T00:00:00.000Z' };
    const rankOf = (id: string) => (id.startsWith('x') ? undefined : tie);
    expect(byUrgency(['x1', 'b', 'x2', 'a'], rankOf)).toEqual(['b', 'a', 'x1', 'x2']);
  });
});

describe('rosterRankOf', () => {
  it('orders a tree by depth and wait rather than roster order', () => {
    const agents = [
      agent('deep', 4, '2026-10-01T00:00:00.000Z'),
      agent('late', 1, '2026-10-05T00:00:00.000Z'),
      agent('early', 1, '2026-10-02T00:00:00.000Z'),
    ];
    const rankOf = rosterRankOf(agents);
    const decisions = agents.map(entry => failed(entry.id));
    expect(byUrgency(decisions, decision => rankOf(decision.sessionId)).map(decision => decision.sessionId)).toEqual([
      'early',
      'late',
      'deep',
    ]);
  });
});

describe('foldPath', () => {
  it('shows the whole chain down to depth 3', () => {
    expect(foldPath(['Quest', 'Ada'])).toBe('Quest > Ada');
    expect(foldPath(['Quest', 'Ada', 'Bo', 'Cy'])).toBe('Quest > Ada > Bo > Cy');
  });

  it('folds the middle from depth 4 down, keeping the root, the parent and the asker', () => {
    expect(foldPath(['Quest', 'Ada', 'Bo', 'Cy', 'Dee'])).toBe('Quest > \u2026 > Cy > Dee');
    expect(foldPath(['Quest', 'Ada', 'Bo', 'Cy', 'Dee', 'Eve'])).toBe('Quest > \u2026 > Dee > Eve');
  });
});

describe('viaLine', () => {
  it('says nothing for a direct child', () => {
    expect(viaLine(['Ada'])).toBeUndefined();
    expect(viaLine([])).toBeUndefined();
  });

  it('names the agents between the root and the asker', () => {
    expect(viaLine(['Ada', 'Bo'])).toBe('via Ada');
    expect(viaLine(['Ada', 'Bo', 'Cy', 'Dee'])).toBe('via Ada > Bo > Cy');
  });
});
