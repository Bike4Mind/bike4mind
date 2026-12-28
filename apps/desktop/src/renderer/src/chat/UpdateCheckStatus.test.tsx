// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialUpdateState, type UpdateCheckResult, type UpdateState } from '@shared/update';
import { type CheckRun, MIN_SCAN_MS, OUTCOME_HOLD_MS, UpdateCheckStatus, useCheckRun } from './UpdateCheckStatus';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const checked = async (): Promise<UpdateCheckResult> => 'checked';
const base = (patch: Partial<UpdateState>): UpdateState => ({ ...initialUpdateState('1.0.0', true), ...patch });

type Reading = ReturnType<typeof useCheckRun>;

let root: Root | null = null;
let host: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

function Probe({
  state,
  check,
  onRender,
}: {
  state: UpdateState;
  check: () => Promise<UpdateCheckResult>;
  onRender(value: Reading): void;
}) {
  onRender(useCheckRun(state, check));
  return null;
}

/** Mounts the hook; `rerender` swaps the state the way a push from main would. */
function renderHook(state: UpdateState, check: () => Promise<UpdateCheckResult>, { strict = false } = {}) {
  const result = {} as { current: Reading };
  const paint = (next: UpdateState) => {
    const probe = <Probe state={next} check={check} onRender={value => (result.current = value)} />;
    act(() => root?.render(strict ? <StrictMode>{probe}</StrictMode> : probe));
  };
  paint(state);
  return { result, rerender: paint };
}

describe('useCheckRun', () => {
  it('scans for at least MIN_SCAN_MS even when the check settles at once', async () => {
    const { result } = renderHook(base({ status: 'up-to-date' }), checked);

    act(() => result.current.start());
    expect(result.current.run.phase).toBe('scanning');

    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS - 1));
    expect(result.current.run.phase).toBe('scanning');

    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(result.current.run).toEqual({ phase: 'settled', outcome: { kind: 'up-to-date' } });
  });

  it("settles under StrictMode's mount-unmount-mount, as the dev app runs it", async () => {
    const { result } = renderHook(base({ status: 'up-to-date' }), checked, { strict: true });

    act(() => result.current.start());
    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS));
    expect(result.current.run).toEqual({ phase: 'settled', outcome: { kind: 'up-to-date' } });
  });

  it('shows a press as scanning while an offer is on screen, where the status never changes', async () => {
    const offered = base({ status: 'available', version: '2.0.0' });
    const { result } = renderHook(offered, checked);

    act(() => result.current.start());
    expect(result.current.run.phase).toBe('scanning');

    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS));
    expect(result.current.run).toEqual({ phase: 'settled', outcome: { kind: 'unchanged', version: '2.0.0' } });
  });

  it('reports a version the check found, read from the state after it settled', async () => {
    const { result, rerender } = renderHook(base({ status: 'up-to-date' }), checked);

    act(() => result.current.start());
    rerender(base({ status: 'available', version: '2.1.0' }));

    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS));
    expect(result.current.run).toEqual({ phase: 'settled', outcome: { kind: 'found', version: '2.1.0' } });
  });

  it('reports a failed check as unreachable even though main kept the offer in state', async () => {
    const offered = base({ status: 'available', version: '2.0.0' });
    const { result } = renderHook(offered, async () => 'unreachable');

    act(() => result.current.start());
    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS));
    expect(result.current.run).toEqual({ phase: 'settled', outcome: { kind: 'unreachable' } });
  });

  it('treats a rejected check as unreachable', async () => {
    const { result } = renderHook(base({ status: 'idle' }), () => Promise.reject(new Error('channel closed')));

    act(() => result.current.start());
    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS));
    expect(result.current.run).toEqual({ phase: 'settled', outcome: { kind: 'unreachable' } });
  });

  it('does not show an outcome when main skips the check', async () => {
    const { result } = renderHook(base({ status: 'available', version: '2.0.0' }), async () => 'skipped');

    act(() => result.current.start());
    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS));
    expect(result.current.run.phase).toBe('idle');
  });

  it('drops the outcome after OUTCOME_HOLD_MS', async () => {
    const { result } = renderHook(base({ status: 'up-to-date' }), checked);

    act(() => result.current.start());
    await act(async () => vi.advanceTimersByTimeAsync(MIN_SCAN_MS));
    expect(result.current.run.phase).toBe('settled');

    await act(async () => vi.advanceTimersByTimeAsync(OUTCOME_HOLD_MS));
    expect(result.current.run.phase).toBe('idle');
  });

  it("shows main's own timed check as scanning without a press", () => {
    const { result } = renderHook(base({ status: 'checking' }), checked);
    expect(result.current.run.phase).toBe('scanning');
  });
});

describe('UpdateCheckStatus', () => {
  const renderStatus = (run: CheckRun, checkedAt: number | null) => {
    act(() => root?.render(<UpdateCheckStatus run={run} checkedAt={checkedAt} />));
    return (testId: string) => host.querySelector(`[data-testid="${testId}"]`);
  };

  it('narrates a running check with the radar', () => {
    const find = renderStatus({ phase: 'scanning' }, 0);
    expect(find('update-radar')?.getAttribute('data-tone')).toBe('scanning');
    expect(find('update-last-checked')?.textContent).toBe('Asking the update server...');
  });

  it('names the outcome next to the fresh timestamp', () => {
    const find = renderStatus({ phase: 'settled', outcome: { kind: 'found', version: '2.1.0' } }, 0);
    expect(find('update-check-outcome')?.textContent).toBe('Found version 2.1.0');
    expect(find('update-last-checked')?.textContent).toMatch(/^Last checked /);
  });

  it('is just the timestamp at rest', () => {
    const find = renderStatus({ phase: 'idle' }, null);
    expect(find('update-radar')).toBeNull();
    expect(find('update-check-outcome')).toBeNull();
    expect(find('update-last-checked')?.textContent).toBe('Not checked yet');
  });
});
