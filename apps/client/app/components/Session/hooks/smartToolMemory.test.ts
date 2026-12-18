import { describe, it, expect, beforeEach } from 'vitest';
import { useSmartToolMemory } from './smartToolMemory';

const memory = () => useSmartToolMemory.getState();

describe('useSmartToolMemory', () => {
  beforeEach(() => {
    useSmartToolMemory.setState({ bySession: {} });
  });

  it('accumulates tools per session without duplicates', () => {
    memory().remember('s1', ['wolfram_alpha']);
    expect(memory().remember('s1', ['wolfram_alpha', 'math_evaluate'])).toEqual(['wolfram_alpha', 'math_evaluate']);
  });

  it('never remembers a tool that forces complex classification', () => {
    expect(memory().remember('s1', ['image_generation', 'recharts'])).toEqual([]);
  });

  it('moves an optimistic session to its real id, merging with anything already there', () => {
    memory().remember('tmp', ['wolfram_alpha', 'math_evaluate']);
    memory().remember('real', ['math_evaluate', 'current_datetime']);

    memory().migrate('tmp', 'real');

    expect(memory().bySession).toEqual({ real: ['math_evaluate', 'current_datetime', 'wolfram_alpha'] });
  });

  it('leaves the store alone when there is nothing to move', () => {
    memory().remember('real', ['wolfram_alpha']);
    memory().migrate('tmp', 'real');
    memory().migrate('real', 'real');
    expect(memory().bySession).toEqual({ real: ['wolfram_alpha'] });
  });

  it('forgets a session', () => {
    memory().remember('tmp', ['wolfram_alpha']);
    memory().forget('tmp');
    expect(memory().bySession).toEqual({});
  });
});
