import { describe, expect, it } from 'vitest';
import type { IterationStep } from '@client/app/stores/useAgentExecutionStore';
import { directProgress } from './useDirectRunProgress';

let n = 0;
const step = (type: 'action' | 'observation', toolName: string, content = ''): IterationStep => ({
  iteration: n++,
  step: { type, content, metadata: { toolName, timestamp: n } },
  isComplete: true,
  receivedAt: n,
});
const call = (toolName: string) => step('action', toolName);
const result = (toolName: string, value: unknown) =>
  step('observation', toolName, typeof value === 'string' ? value : JSON.stringify(value));

const active = { isActive: true, shotCount: 0 };

describe('directProgress', () => {
  it('starts with every step pending', () => {
    const progress = directProgress([], active);
    expect(progress.started).toBe(false);
    expect(Object.values(progress.steps).map(s => s.state)).toEqual(['pending', 'pending', 'pending', 'pending']);
  });

  it('follows tool calls and results, counting finished shots against the storyboard', () => {
    const progress = directProgress(
      [
        call('production_storyboard'),
        result('production_storyboard', { shots: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }),
        call('production_generate_shot'),
        result('production_generate_shot', {
          shots: [
            { id: 'a', chosenFileId: 'f1' },
            { id: 'b', pending: ['job'] },
          ],
        }),
      ],
      active
    );
    expect(progress.steps.storyboard.state).toBe('done');
    expect(progress.steps.shots.state).toBe('running');
    expect(progress.shots).toEqual({ done: 1, total: 3 });
    expect(progress.steps.audio.state).toBe('pending');
  });

  it('marks a step failed on an Error result, with its message', () => {
    const progress = directProgress(
      [call('production_add_audio'), result('production_add_audio', 'Error: no voice')],
      active
    );
    expect(progress.steps.audio).toEqual({ state: 'failed', error: 'no voice' });
  });

  it('fails a step left running when the run ends', () => {
    const progress = directProgress([call('production_assemble')], {
      isActive: false,
      error: 'Out of credits',
      shotCount: 0,
    });
    expect(progress.steps.assemble).toEqual({ state: 'failed', error: 'Out of credits' });
  });

  it('falls back to the production shot count without a storyboard in this run', () => {
    const progress = directProgress([call('production_assemble'), result('production_assemble', { clips: 2 })], {
      isActive: false,
      shotCount: 4,
    });
    expect(progress.steps.assemble.state).toBe('done');
    expect(progress.shots).toEqual({ done: 0, total: 4 });
  });

  it('ignores other tools', () => {
    expect(directProgress([call('web_search')], active).started).toBe(false);
  });
});
