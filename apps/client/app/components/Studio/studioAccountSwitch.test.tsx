import type { ComponentType } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { ImageModels } from '@bike4mind/common';
import { toPublicMusicModel } from '@bike4mind/server-utils/musicGenerations/listUsableMusicModels';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post } }));
vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: () => false }));
vi.mock('@client/app/hooks/agent/useImageBrowser', () => ({
  useImageBrowser: () => ({ isImageBrowserOpen: false, imageFiles: [] }),
}));
vi.mock('@client/app/components/Agent/ImageBrowserModal', () => ({ default: () => null }));
vi.mock('@client/app/components/ImageStudio/useReferenceCutouts', () => ({
  useReferenceCutouts: () => ({ cutoutOf: () => undefined, toggleCutout: vi.fn() }),
}));

import { useSelectedAccount } from '@client/app/components/Credits/selectedAccountStore';
import { rangeModel } from '@client/app/hooks/data/__test__/videoGenerationFixtures';
import ImageStudioWorkspace from '@client/app/components/ImageStudio/ImageStudioWorkspace';
import MusicStudioWorkspace from '@client/app/components/MusicStudio/MusicStudioWorkspace';
import VideoStudioWorkspace from '@client/app/components/VideoStudio/VideoStudioWorkspace';

type Workspace = ComponentType<{ testId: string; createV2?: boolean }>;
type Model = { id: string; display_name: string };

const theme = extendTheme({ ...getThemeConfig() });
const select = (id: string) =>
  act(() => useSelectedAccount.getState().setSelectedAccount({ id, name: id, personal: false, credits: 1 }));

/** Answers the next model-list request only when the test says so. */
const deferList = () => {
  let answer: (models: Model[]) => void = () => undefined;
  h.get.mockReturnValueOnce(
    new Promise(resolve => {
      answer = models => resolve({ data: { models } });
    })
  );
  return (models: Model[]) => act(async () => answer(models));
};

const image = (id: string, display_name: string): Model => ({ id, display_name });
// Same capabilities under another id, so a pick or a switch leaves every value valid and only the account matters.
const music = toPublicMusicModel('music_v2');
const otherMusic = { ...music, id: 'synthetic-music', display_name: 'Synthetic Music' };
const otherVideo = { ...rangeModel, id: 'synthetic-video', display_name: 'Synthetic Video' };

const CASES: [string, Workspace, string, boolean, Model, Model][] = [
  [
    'image',
    ImageStudioWorkspace,
    'image-form',
    true,
    image(ImageModels.GPT_IMAGE_1_5, 'GPT Image 1.5'),
    image(ImageModels.GEMINI_3_1_FLASH_IMAGE, 'Nano Banana 2'),
  ],
  ['video', VideoStudioWorkspace, 'video-form', false, rangeModel, otherVideo],
  ['video (Create v2)', VideoStudioWorkspace, 'video-form', true, rangeModel, otherVideo],
  ['music', MusicStudioWorkspace, 'music-form', false, music, otherMusic],
  ['music (Create v2)', MusicStudioWorkspace, 'music-form', true, music, otherMusic],
];

beforeEach(() => {
  h.get.mockReset();
  h.post.mockReset();
  useSelectedAccount.getState().setSelectedAccount(null);
});

describe.each(CASES)('%s form on an account switch', (_name, Workspace, form, createV2, first, second) => {
  const prompt = () => screen.getByTestId(`${form}-prompt-input`);
  const submit = () => screen.getByTestId(`${form}-submit-btn`);

  /** Opens the form as org-1, picks the model that is not the default, and types a prompt. Returns the pick. */
  const openWithPick = async () => {
    h.get.mockResolvedValueOnce({ data: { models: [first, second] } });
    select('org-1');
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CssVarsProvider theme={theme}>
          <Workspace testId="studio" createV2={createV2} />
        </CssVarsProvider>
      </QueryClientProvider>
    );
    await waitFor(() => expect(prompt()).toBeInTheDocument());
    let picked = second;
    if (createV2) {
      fireEvent.click(screen.getByTestId(`${form}-model-change-btn`));
      const showAll = screen.queryByTestId(`${form}-model-show-all-btn`);
      if (showAll?.textContent?.startsWith('Show all')) fireEvent.click(showAll);
      const isDefault = (model: Model) =>
        screen.getByTestId(`${form}-model-option-${model.id}`).getAttribute('data-selected') === 'true';
      picked = isDefault(first) ? second : first;
      fireEvent.click(screen.getByTestId(`${form}-model-option-${picked.id}-radio`));
    } else {
      fireEvent.click(screen.getByTestId(`${form}-model-select`));
      fireEvent.click(screen.getByRole('option', { name: second.display_name }));
    }
    fireEvent.change(prompt(), { target: { value: 'a red fox' } });
    expect(submit()).toBeEnabled();
    return picked;
  };

  const submittedModel = async () => {
    h.post.mockReturnValue(new Promise(() => undefined));
    fireEvent.click(submit());
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
    return JSON.stringify(h.post.mock.calls[0][1]);
  };

  it('keeps the prompt and the picked model, and holds submit until the new list is in', async () => {
    const picked = await openWithPick();
    const answer = deferList();
    select('org-2');

    expect(prompt()).toHaveValue('a red fox');
    expect(submit()).toBeDisabled();

    await answer([first, second]);
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(prompt()).toHaveValue('a red fox');
    expect(screen.queryByTestId(`${form}-changes`)).not.toBeInTheDocument();
    expect(await submittedModel()).toContain(`"${picked.id}"`);
  });

  it('moves to an allowed model and says so when the new account cannot use the picked one', async () => {
    const picked = await openWithPick();
    const other = picked === first ? second : first;
    const answer = deferList();
    select('org-2');
    await answer([other]);

    await waitFor(() => expect(submit()).toBeEnabled());
    expect(prompt()).toHaveValue('a red fox');
    expect(screen.getByTestId(`${form}-changes`)).toHaveTextContent(
      `The selected model is no longer available; switched to ${other.display_name}.`
    );
    expect(await submittedModel()).toContain(`"${other.id}"`);
  });

  it('drops the form when the new account has no model', async () => {
    await openWithPick();
    const answer = deferList();
    select('org-2');
    await answer([]);
    await waitFor(() => expect(screen.getByTestId('studio-empty')).toBeInTheDocument());
  });
});
