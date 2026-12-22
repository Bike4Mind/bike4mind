import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { toast } from 'sonner';
import { copyTextWithToast } from './copyToClipboard';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const setClipboard = (value: unknown) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value });

describe('copyTextWithToast', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('copies the text and shows the success message', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    await copyTextWithToast('hello', 'Link copied', 'Nope');

    expect(writeText).toHaveBeenCalledWith('hello');
    expect(toast.success).toHaveBeenCalledWith('Link copied');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ['a rejected write', { writeText: () => Promise.reject(new Error('denied')) }],
    ['no clipboard', undefined],
  ])('shows the error message on %s', async (_, clipboard) => {
    setClipboard(clipboard);

    await copyTextWithToast('hello', 'Link copied', 'Nope');

    expect(toast.error).toHaveBeenCalledWith('Nope');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps the default error message when none is passed', async () => {
    setClipboard(undefined);

    await copyTextWithToast('hello');

    expect(toast.error).toHaveBeenCalledWith("Couldn't copy - select the code manually");
  });
});
