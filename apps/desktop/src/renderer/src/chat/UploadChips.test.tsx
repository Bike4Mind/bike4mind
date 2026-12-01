// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadChips } from './UploadChips';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const handlers = () => ({ onCancel: vi.fn(), onRetry: vi.fn(), onDismiss: vi.fn() });

describe('UploadChips', () => {
  it('shows how far a file has got and cancels it by its key', () => {
    const on = handlers();
    act(() =>
      root.render(
        <UploadChips
          uploads={[{ key: 'b1:0', name: 'report.pdf', totalBytes: 2048, sentBytes: 1024, state: 'uploading' }]}
          failed={[]}
          {...on}
        />
      )
    );

    expect(byTestId('attachment-upload-name')?.textContent).toBe('report.pdf');
    expect(byTestId('attachment-upload-progress')?.textContent).toBe('1 KB of 2 KB');
    act(() => byTestId('attachment-upload-cancel-btn')?.click());
    expect(on.onCancel).toHaveBeenCalledWith('b1:0');
  });

  it('shows why a file failed and retries or dismisses it by its key', () => {
    const on = handlers();
    const reason = 'The connection to the host was lost before the file was sent.';
    act(() =>
      root.render(<UploadChips uploads={[]} failed={[{ key: 'b1:failed:0', name: 'shot.png', reason }]} {...on} />)
    );

    expect(byTestId('attachment-failed-reason')?.textContent).toBe(reason);
    act(() => byTestId('attachment-failed-retry-btn')?.click());
    expect(on.onRetry).toHaveBeenCalledWith('b1:failed:0');
    act(() => byTestId('attachment-failed-dismiss-btn')?.click());
    expect(on.onDismiss).toHaveBeenCalledWith('b1:failed:0');
  });

  it('draws nothing with nothing in flight or failed', () => {
    act(() => root.render(<UploadChips uploads={[]} failed={[]} {...handlers()} />));
    expect(container.innerHTML).toBe('');
  });
});
