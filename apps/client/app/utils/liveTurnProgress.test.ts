import { describe, expect, it } from 'vitest';
import { AWAITING_MODEL_STATUS, type LiveTurnProgress } from '@bike4mind/common';
import { describeReplyStatus, nextTurnProgress } from './liveTurnProgress';

const RETRYING = 'AI service is slow, retrying...';
const label = (turnProgress: LiveTurnProgress, statusMessage: string | null = null, passedStatus?: string) =>
  describeReplyStatus({ status: 'running' }, { turnProgress, statusMessage, passedStatus, stopped: false }).status;

describe('describeReplyStatus', () => {
  it.each<[LiveTurnProgress, string]>([
    [{ phase: 'preparing' }, 'Getting ready'],
    [{ phase: 'waiting_for_model' }, 'Waiting for the model'],
    [{ phase: 'thinking' }, 'Thinking'],
    [{ phase: 'writing' }, 'Writing'],
    [{ phase: 'finishing' }, 'Finishing up'],
    [{ phase: 'tool_call' }, 'Running a tool'],
    [{ phase: 'tool_call', tools: { running: 1, name: 'web_search' } }, 'Using Web Search'],
    [{ phase: 'tool_call', tools: { running: 1, name: 'acme__secret_thing' } }, 'Running a tool'],
    [{ phase: 'tool_call', tools: { running: 3 } }, 'Running 3 tools'],
    [{ phase: 'tool_call', readingResults: true }, 'Reading the results'],
  ])('%j reads "%s"', (progress, expected) => {
    expect(label(progress, AWAITING_MODEL_STATUS)).toBe(expected);
  });

  it('shows a step the server named until the work moves on', () => {
    expect(label({ phase: 'waiting_for_model' }, RETRYING)).toBe(RETRYING);
    expect(label({ phase: 'thinking' }, RETRYING, RETRYING)).toBe('Thinking');
  });

  it('counts the tools instead of repeating the message of one that finished', () => {
    const done = 'WebFetch completed successfully';
    expect(label({ phase: 'tool_call', tools: { running: 2 } }, done)).toBe('Running 2 tools');
    expect(label({ phase: 'tool_call', tools: { running: 1, name: 'web_fetch' } }, done)).toBe(done);
  });

  it('keeps the old text for a server that sends no progress', () => {
    const line = describeReplyStatus({ status: 'running' }, { statusMessage: AWAITING_MODEL_STATUS, stopped: false });
    expect(line).toEqual({ status: AWAITING_MODEL_STATUS, thinkingSilently: true });
  });

  it('lets a Stop in progress win over the phase and a stall', () => {
    const turnProgress = { phase: 'thinking', stalled: { autoRetry: true, freeRetry: true } } as const;
    const line = describeReplyStatus(
      { status: 'running' },
      { statusMessage: 'Cancelling generation...', passedStatus: undefined, turnProgress, stopped: true }
    );
    expect(line).toEqual({ status: 'Cancelling generation...', thinkingSilently: false });
  });

  it('explains a long wait only while the model has shown nothing', () => {
    const thinking = { turnProgress: { phase: 'thinking' }, statusMessage: null, stopped: false } as const;
    expect(describeReplyStatus({ status: 'running' }, thinking).thinkingSilently).toBe(true);
    expect(describeReplyStatus({ status: 'running', replies: ['Hi'] }, thinking).thinkingSilently).toBe(false);
  });
});

describe('nextTurnProgress', () => {
  const prev = { quest: { id: 'q1' }, turnProgress: { phase: 'waiting_for_model' } as const, statusMessage: RETRYING };
  const frame = { questId: 'q1', isComplete: false };

  it('marks a named step as passed when the phase changes without a new one', () => {
    expect(nextTurnProgress(prev, { ...frame, turnProgress: { phase: 'thinking' } }).passedStatus).toBe(RETRYING);
  });

  it('keeps the step while the same work goes on, or goes silent', () => {
    const stalled = { autoRetry: true, freeRetry: true };
    expect(nextTurnProgress(prev, { ...frame, turnProgress: { phase: 'waiting_for_model', stalled } })).toEqual({
      turnProgress: { phase: 'waiting_for_model', stalled },
      passedStatus: undefined,
    });
  });

  it('shows a new step that arrives together with a phase change', () => {
    const next = nextTurnProgress(
      { ...prev, passedStatus: RETRYING },
      { ...frame, statusMessage: 'Searching', turnProgress: { phase: 'tool_call' } }
    );
    expect(next.passedStatus).toBeUndefined();
  });

  it('forgets everything when the turn ends', () => {
    expect(nextTurnProgress(prev, { ...frame, isComplete: true })).toEqual({});
  });
});
