import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  put: vi.fn(),
  setCurrentUser: vi.fn(),
  user: { id: 'user-1', voiceOverrideId: null, voiceSystemPromptOverride: null, voiceModelId: null } as Record<
    string,
    unknown
  >,
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { put: h.put } }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: h.user, setCurrentUser: h.setCurrentUser }),
}));
vi.mock('@client/app/hooks/data/elevenLabsVoices', () => ({ useElevenLabsVoices: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({
    data: [
      { id: 'gpt-5.5', name: 'GPT-5.5', type: 'text' },
      { id: 'flux-pro', name: 'Flux Pro', type: 'image' },
    ],
  }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import VoiceCustomizeModal from './VoiceCustomizeModal';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderModal = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <VoiceCustomizeModal open onClose={vi.fn()} agentName="Voice" />
    </CssVarsProvider>
  );

describe('VoiceCustomizeModal - voice model', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.put.mockResolvedValue({ data: h.user });
  });

  it('offers the chat models only, under the fast default', async () => {
    renderModal();
    fireEvent.click(screen.getByTestId('voice-customize-model').querySelector('button')!);
    const options = await screen.findAllByRole('option');
    expect(options.map(o => o.textContent)).toEqual(['Claude Haiku 5.5 (fastest, default)', 'GPT-5.5']);
  });

  it('saves the picked model as the voice model', async () => {
    renderModal();
    fireEvent.click(screen.getByTestId('voice-customize-model').querySelector('button')!);
    fireEvent.click(await screen.findByRole('option', { name: 'GPT-5.5' }));
    fireEvent.click(screen.getByTestId('voice-customize-save'));
    await waitFor(() =>
      expect(h.put).toHaveBeenCalledWith(
        '/api/users/user-1/update',
        expect.objectContaining({ voiceModelId: 'gpt-5.5' })
      )
    );
  });
});
