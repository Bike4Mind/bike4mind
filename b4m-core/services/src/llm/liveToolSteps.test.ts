import { describe, expect, it } from 'vitest';
import {
  LiveToolSteps,
  MAX_FRAME_PARAMETERS_CHARS,
  MAX_STEP_PARAMETERS_CHARS,
  MAX_STEP_STRING_CHARS,
} from './liveToolSteps';

type Call = { name: string; arguments?: string; id?: string; returnValue?: string; success?: boolean };

const search = (overrides: Partial<Call> = {}): Call => ({
  id: 't1',
  name: 'web_search',
  arguments: '{"query":"lakes"}',
  ...overrides,
});

describe('LiveToolSteps', () => {
  it('follows one call from the model opening it, through running, to done', () => {
    const steps = new LiveToolSteps();
    const toolsUsed: Call[] = [];
    expect(steps.observe({ toolsUsed, toolStarted: { id: 't1', name: 'web_search' } })).toBe(true);
    expect(steps.toFrame()).toEqual([{ id: 't1', name: 'web_search', parameters: {}, status: 'running' }]);

    // The adapter pushes onto its own array, then stamps the result on the same entry.
    toolsUsed.push(search());
    expect(steps.observe({ toolsUsed })).toBe(true);
    expect(steps.toFrame()).toEqual([
      { id: 't1', name: 'web_search', parameters: { query: 'lakes' }, status: 'running' },
    ]);

    Object.assign(toolsUsed[0], { success: true, returnValue: 'private result' });
    expect(steps.observe({ toolsUsed })).toBe(true);
    expect(steps.toFrame()).toEqual([
      { id: 't1', name: 'web_search', parameters: { query: 'lakes' }, success: true, status: 'done' },
    ]);
  });

  it('never shows a call twice when a frame is built before its callback', () => {
    const steps = new LiveToolSteps();
    const toolsUsed: Call[] = [];
    steps.observe({ toolsUsed, toolStarted: { id: 't1', name: 'web_search' } });
    toolsUsed.push(search());
    expect(steps.toFrame()).toHaveLength(1);
  });

  it('replaces one started call per finished one when the provider gives no ids', () => {
    const steps = new LiveToolSteps();
    const toolsUsed: Call[] = [];
    steps.observe({ toolsUsed, toolStarted: { name: 'web_search' } });
    steps.observe({ toolsUsed, toolStarted: { name: 'web_search' } });
    toolsUsed.push(search({ id: undefined }));
    steps.observe({ toolsUsed });
    expect(steps.toFrame()).toHaveLength(2);
  });

  it('keeps the steps through a callback that carries no toolsUsed', () => {
    const steps = new LiveToolSteps();
    steps.observe({ toolsUsed: [search({ success: true })] });
    expect(steps.observe({})).toBe(false);
    expect(steps.observe(undefined)).toBe(false);
    expect(steps.toFrame()).toHaveLength(1);
  });

  it('reports a change only when a step is added or changes status', () => {
    const steps = new LiveToolSteps();
    const toolsUsed = [search()];
    expect(steps.observe({ toolsUsed: [] })).toBe(false);
    expect(steps.observe({ toolsUsed })).toBe(true);
    expect(steps.observe({ toolsUsed })).toBe(false);
  });

  it('marks a failed call, without its error text', () => {
    const steps = new LiveToolSteps();
    steps.observe({ toolsUsed: [search({ success: false, returnValue: 'private error' })] });
    expect(steps.toFrame()[0]).toMatchObject({ success: false, status: 'error' });
    expect(JSON.stringify(steps.toFrame())).not.toContain('private error');
  });

  it('starts over on a retry', () => {
    const steps = new LiveToolSteps();
    steps.observe({ toolsUsed: [search()], toolStarted: { id: 't2', name: 'image_generation' } });
    steps.reset();
    expect(steps.toFrame()).toEqual([]);
    expect(steps.observe({ toolsUsed: [search()] })).toBe(true);
    expect(steps.toFrame()).toHaveLength(1);
  });

  it('cuts long strings, nested ones included', () => {
    const steps = new LiveToolSteps();
    const long = 'x'.repeat(MAX_STEP_STRING_CHARS + 50);
    steps.observe({ toolsUsed: [search({ arguments: JSON.stringify({ a: long, b: [{ c: long }] }) })] });
    const cut = `${'x'.repeat(MAX_STEP_STRING_CHARS)}...`;
    expect(steps.toFrame()[0].parameters).toEqual({ a: cut, b: [{ c: cut }] });
  });

  it('keeps the step but drops parameters that are still too large', () => {
    const steps = new LiveToolSteps();
    const many = Object.fromEntries(Array.from({ length: MAX_STEP_PARAMETERS_CHARS }, (_, i) => [`k${i}`, i]));
    steps.observe({ toolsUsed: [search({ arguments: JSON.stringify(many) })] });
    expect(steps.toFrame()[0]).toMatchObject({ name: 'web_search', parameters: {} });
  });

  it('bounds a whole frame, giving up the oldest parameters first and no steps', () => {
    const steps = new LiveToolSteps();
    const body = Object.fromEntries(['a', 'b', 'c', 'd'].map(key => [key, 'x'.repeat(190)]));
    const toolsUsed = Array.from({ length: 60 }, (_, i) =>
      search({ id: `t${i}`, arguments: JSON.stringify(body), success: true })
    );
    steps.observe({ toolsUsed });
    const frame = steps.toFrame();
    expect(frame.map(step => step.id)).toEqual(toolsUsed.map(call => call.id));
    expect(frame[0].parameters).toEqual({});
    expect(frame.at(-1)?.parameters).toEqual(body);
    const total = frame.reduce((sum, step) => sum + Object.values(step.parameters).join('').length, 0);
    expect(total).toBeLessThanOrEqual(MAX_FRAME_PARAMETERS_CHARS);
  });

  it.each(['{"query":', '[1]', '"text"', 'null'])(
    'sends no parameters for arguments that are not an object: %s',
    raw => {
      const steps = new LiveToolSteps();
      steps.observe({ toolsUsed: [search({ arguments: raw })] });
      expect(steps.toFrame()[0].parameters).toEqual({});
    }
  );
});
