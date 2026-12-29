import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IFabFileDocument } from '@bike4mind/common';
import { VectorRepairIcon, VectorRepairStatus } from './VectorRepairStatus';

const mutate = vi.fn();
vi.mock('@client/app/hooks/data/useRetryVectorize', () => ({
  useRetryVectorize: () => ({ mutate, isPending: false }),
}));

const file = { id: 'f1', fileName: 'notes.pdf' } as IFabFileDocument;

describe('VectorRepairStatus', () => {
  beforeEach(() => mutate.mockClear());

  it('announces the state and retries from a named button', () => {
    render(<VectorRepairStatus file={file} state="gaveUp" isSharedToMe={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'Retry making notes.pdf searchable' }));

    expect(screen.getByRole('status').textContent).toBe("Couldn't make this file searchable.");
    expect(mutate).toHaveBeenCalledWith('f1');
  });

  it('disables Retry while repairing', () => {
    render(<VectorRepairStatus file={file} state="repairing" isSharedToMe={false} />);

    expect((screen.getByTestId('vector-repair-retry-btn-f1') as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    ['retrying', false],
    ['gaveUp', true],
  ] as const)('offers no button for %s (shared: %s)', (state, isSharedToMe) => {
    render(<VectorRepairStatus file={file} state={state} isSharedToMe={isSharedToMe} />);

    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps its tooltip reachable inside a card that turns pointer events off', () => {
    render(
      <div style={{ pointerEvents: 'none' }}>
        <VectorRepairIcon fileId="f1" state="gaveUp" isSharedToMe={false} />
      </div>
    );

    expect(getComputedStyle(screen.getByTestId('vector-repair-icon-f1')).pointerEvents).toBe('auto');
  });
});
