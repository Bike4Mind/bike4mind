import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IChatHistoryItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  trackUpsell: vi.fn(),
  user: { id: 'u1', isAdmin: false } as { id: string; isAdmin: boolean } | null,
  account: null as { id: string; personal: boolean } | null,
  research: false,
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: mocks.get } }));
vi.mock('@client/app/utils/funnelEvents', () => ({ trackUpsell: mocks.trackUpsell }));
vi.mock('@client/app/utils/commands', () => ({
  startsWithKnownCommand: (input: string) => input.startsWith('/image'),
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: mocks.user }) }));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (select: (s: unknown) => unknown) => select({ researchMode: { enabled: mocks.research } }),
}));
vi.mock('@client/app/components/Credits/selectedAccountStore', () => ({
  useSelectedAccount: (select: (s: unknown) => unknown) => select({ selectedAccount: mocks.account }),
}));

import { MODEL_TRIAL_SURFACE, ModelTrialAction } from './ModelTrialAction';

const appTheme = extendTheme({ ...getThemeConfig() });
const message = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'q1',
    prompt: 'Why is the sky blue?',
    type: 'message',
    promptMeta: { model: { name: 'free-model' } },
    ...overrides,
  }) as unknown as IChatHistoryItem;

const show = (messageData = message(), onSendMessage = vi.fn().mockResolvedValue(undefined)) => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <ModelTrialAction messageData={messageData} onSendMessage={onSendMessage} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return onSendMessage;
};
const offer = (remaining: number) =>
  mocks.get.mockResolvedValue({ data: { offer: { modelId: 'better', modelName: 'Better', remaining } } });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mocks, { user: { id: 'u1', isAdmin: false }, account: null, research: false });
  offer(3);
});

describe('ModelTrialAction', () => {
  it('names the model and what is left, and records one impression', async () => {
    show();
    expect(await screen.findByTestId('model-trial-try-btn')).toHaveTextContent('Try with Better');
    expect(screen.getByTestId('model-trial-remaining')).toHaveTextContent('3 free tries left');
    expect(mocks.trackUpsell.mock.calls).toEqual([['impression', { surface: MODEL_TRIAL_SURFACE }]]);
  });

  it('uses the singular for the last try', async () => {
    offer(1);
    show();
    expect(await screen.findByText('1 free try left')).toBeInTheDocument();
  });

  it('asks the question again as a new turn, then reads the offer again', async () => {
    const onSendMessage = show();
    fireEvent.click(await screen.findByTestId('model-trial-try-btn'));
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
    const [sent, options] = onSendMessage.mock.calls[0];
    expect(sent).toMatchObject({ id: undefined, prompt: 'Why is the sky blue?' });
    expect(options).toEqual({ modelTrial: { modelId: 'better' } });
    expect(mocks.trackUpsell).toHaveBeenLastCalledWith('click', { surface: MODEL_TRIAL_SURFACE });
  });

  it('sends once while a try is on its way', async () => {
    const onSendMessage = show(
      message(),
      vi.fn(() => new Promise<void>(() => {}))
    );
    const button = await screen.findByTestId('model-trial-try-btn');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onSendMessage).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
  });

  it('renders nothing without an offer, when the read fails, or under the trial model itself', async () => {
    mocks.get.mockResolvedValueOnce({ data: { offer: null } });
    show();
    mocks.get.mockRejectedValueOnce(new Error('down'));
    show();
    show(message({ promptMeta: { model: { name: 'better' } } }));
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(3));
    expect(screen.queryByTestId('model-trial-action')).toBeNull();
    expect(mocks.trackUpsell).not.toHaveBeenCalled();
  });

  it.each<[string, () => IChatHistoryItem | void]>([
    ['an organization account', () => void (mocks.account = { id: 'org', personal: false })],
    ['an admin', () => void (mocks.user = { id: 'u1', isAdmin: true })],
    ['research mode', () => void (mocks.research = true)],
    ['an error reply', () => message({ type: 'error' })],
    ['an image reply', () => message({ images: ['a.png'] })],
    ['a slash command', () => message({ prompt: '/image a cat' })],
    ['an empty prompt', () => message({ prompt: ' ' })],
  ])('does not even ask the server for %s', async (_label, arrange) => {
    show(arrange() ?? message());
    await Promise.resolve();
    expect(mocks.get).not.toHaveBeenCalled();
    expect(screen.queryByTestId('model-trial-action')).toBeNull();
  });
});
