import { describe, expect, it } from 'vitest';
import { agentModelLabel } from './agentModelLabel';

const resolve = (id: string) => (id === 'gpt-5.2' ? 'GPT-5.2' : id);

describe('agentModelLabel', () => {
  it('returns the display name of a known model', () => {
    expect(agentModelLabel({ model: 'gpt-5.2' }, resolve)).toBe('GPT-5.2');
  });

  it('falls back to the raw id for a model the catalogue does not know', () => {
    expect(agentModelLabel({ model: 'mystery-1' }, resolve)).toBe('mystery-1');
    expect(agentModelLabel({ model: 'mystery-1' })).toBe('mystery-1');
  });

  it('returns an empty string for an agent with no model, without asking the resolver', () => {
    expect(agentModelLabel({ model: '' }, () => 'never')).toBe('');
  });
});
