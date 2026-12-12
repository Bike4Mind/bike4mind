import { describe, it, expect } from 'vitest';
import { addAgentLine, addPause, addUserLine, applyCorrection, type VoiceTurn } from './realtimeTurns';

const turn = (id: string, prompt: string, reply: string): VoiceTurn => ({ id, prompt, reply });

describe('addUserLine', () => {
  it('opens the first turn with the line as its prompt', () => {
    const { turns, turn: changed } = addUserLine([], 'hello', 't1');
    expect(changed).toEqual(turn('t1', 'hello', ''));
    expect(turns).toEqual([changed]);
  });

  it('joins the open turn while the agent has not answered, keeping its id', () => {
    const before = [turn('t1', 'what is', '')];
    const { turns, turn: changed } = addUserLine(before, 'the time', 'ignored');
    expect(changed).toEqual(turn('t1', 'what is the time', ''));
    expect(turns).toEqual([changed]);
  });

  it('opens a new turn once the previous one has a reply', () => {
    const before = [turn('t1', 'hi', 'hello')];
    const { turns, turn: changed } = addUserLine(before, 'and now', 't2');
    expect(changed).toEqual(turn('t2', 'and now', ''));
    expect(turns).toEqual([before[0], changed]);
  });

  it('trims the line', () => {
    expect(addUserLine([], '  hi  \n', 't1').turn.prompt).toBe('hi');
    expect(addUserLine([turn('t1', 'a', '')], '  b ', 'x').turn.prompt).toBe('a b');
  });

  it('does not mutate the turns it was given', () => {
    const before = [turn('t1', 'a', '')];
    addUserLine(before, 'b', 't2');
    expect(before).toEqual([turn('t1', 'a', '')]);
  });
});

describe('addAgentLine', () => {
  it('opens a turn with an empty prompt when the agent speaks first', () => {
    const { turns, turn: changed } = addAgentLine([], 'Hi there', 't1');
    expect(changed).toEqual(turn('t1', '', 'Hi there'));
    expect(turns).toEqual([changed]);
  });

  it('answers the open turn', () => {
    const { turns, turn: changed } = addAgentLine([turn('t1', 'hi', '')], 'hello', 'ignored');
    expect(changed).toEqual(turn('t1', 'hi', 'hello'));
    expect(turns).toEqual([changed]);
  });

  it('joins further agent lines to the same turn', () => {
    const { turn: changed } = addAgentLine([turn('t1', 'hi', 'hello')], ' how can I help? ', 'ignored');
    expect(changed).toEqual(turn('t1', 'hi', 'hello how can I help?'));
  });

  it('leaves earlier turns untouched', () => {
    const first = turn('t1', 'a', 'b');
    const { turns } = addAgentLine([first, turn('t2', 'c', '')], 'd', 'x');
    expect(turns[0]).toBe(first);
    expect(turns[1]).toEqual(turn('t2', 'c', 'd'));
  });
});

describe('addPause', () => {
  it('opens a fresh exchange after an answered one, so a check-in does not join the old answer', () => {
    const turns: VoiceTurn[] = [{ id: 'a', prompt: 'hi', reply: 'hello' }];
    const paused = addPause(turns, 'b');
    expect(paused).toEqual([...turns, { id: 'b', prompt: '', reply: '' }]);
    expect(addAgentLine(paused, 'Still there?', 'c').turn).toEqual({ id: 'b', prompt: '', reply: 'Still there?' });
  });

  it('leaves an exchange still waiting for its answer as it is', () => {
    const turns: VoiceTurn[] = [{ id: 'a', prompt: 'hi', reply: '' }];
    expect(addPause(turns, 'b')).toBe(turns);
  });
});

describe('applyCorrection', () => {
  it('cuts the last turn back to what was heard', () => {
    const result = applyCorrection([turn('t1', 'q', 'one two three four')], 'one two three four', 'one two...');
    expect(result?.turn).toEqual(turn('t1', 'q', 'one two...'));
    expect(result?.turns).toEqual([result?.turn]);
  });

  it('replaces only the matched tail of a reply made of several lines', () => {
    const result = applyCorrection([turn('t1', 'q', 'first second third')], 'second third', 'sec');
    expect(result?.turn.reply).toBe('first sec');
  });

  it('finds the answer in the turn before when the caller has already spoken again', () => {
    const turns = [turn('t1', 'q1', 'a long answer'), turn('t2', 'q2', '')];
    const result = applyCorrection(turns, 'a long answer', 'a long');
    expect(result?.turn).toEqual(turn('t1', 'q1', 'a long'));
    expect(result?.turns).toEqual([turn('t1', 'q1', 'a long'), turns[1]]);
  });

  it('does not look further back than the last two turns', () => {
    const turns = [turn('t1', 'q1', 'old answer'), turn('t2', 'q2', 'x'), turn('t3', 'q3', 'y')];
    expect(applyCorrection(turns, 'old answer', 'old')).toBeNull();
  });

  it('prefers the newest turn when both contain the text', () => {
    const turns = [turn('t1', 'q', 'same words'), turn('t2', 'q', 'same words')];
    const result = applyCorrection(turns, 'same words', 'same');
    expect(result?.turn.id).toBe('t2');
    expect(result?.turns[0]).toBe(turns[0]);
  });

  it('returns null when the original is not in a recent reply', () => {
    expect(applyCorrection([turn('t1', 'q', 'abc')], 'zzz', 'z')).toBeNull();
  });

  it('returns null when the original is blank', () => {
    expect(applyCorrection([turn('t1', 'q', 'abc')], '   ', 'z')).toBeNull();
  });

  it('returns null when there are no turns', () => {
    expect(applyCorrection([], 'abc', 'a')).toBeNull();
  });

  it('trims the original and the corrected text', () => {
    const result = applyCorrection([turn('t1', 'q', 'hello world')], '  hello world \n', '  hello  ');
    expect(result?.turn.reply).toBe('hello');
  });
});
