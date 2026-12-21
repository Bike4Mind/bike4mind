// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const {
  mockGenerateNewSession,
  mockNavigate,
  setProgrammaticLaunch,
  mockToastError,
  mockUpdateComposition,
  pickState,
  featureState,
  estimateState,
  mockUpload,
} = vi.hoisted(() => ({
  mockGenerateNewSession: vi.fn(),
  mockNavigate: vi.fn(),
  setProgrammaticLaunch: vi.fn(),
  mockToastError: vi.fn(),
  mockUpdateComposition: vi.fn(),
  mockUpload: vi.fn(),
  pickState: { file: null as { id: string; fileName: string } | null },
  featureState: { agentMode: true, orgAgentMode: true, loading: false },
  estimateState: {
    estimate: { credits: 120, partial: false } as { credits: number; partial: boolean } | null,
    unavailable: new Set<string>(),
  },
}));

vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({
    isFeatureEnabled: (feature: string) => feature === 'agentMode' && featureState.agentMode,
    isAdminFeatureEnabled: (key: string) => key === 'EnableAgentMode' && featureState.orgAgentMode,
    isLoading: featureState.loading,
  }),
}));
vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args) } }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mockNavigate }));
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ setQueryData: vi.fn(), invalidateQueries: vi.fn() }),
  useQuery: () => ({ data: undefined, isError: false }),
}));
vi.mock('@client/app/utils/sessionsAPICalls', () => ({ generateNewSession: mockGenerateNewSession }));
vi.mock('@client/app/utils/filesAPICalls', () => ({ createFabFileOnServerWithUpload: mockUpload }));
vi.mock('@client/app/hooks/data/sessions', () => ({ updateSessionsQueryData: vi.fn() }));
vi.mock('@client/app/hooks/data/studioCompositions', () => ({
  useUpdateStudioComposition: () => ({ mutateAsync: mockUpdateComposition }),
  compositionErrorMessage: () => 'Could not save the steps.',
}));
vi.mock('./useDirectEstimate', () => ({
  useDirectEstimate: () => ({ estimate: estimateState.estimate, unavailable: estimateState.unavailable }),
}));
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: (selector: (state: { setProgrammaticLaunch: typeof setProgrammaticLaunch }) => unknown) =>
    selector({ setProgrammaticLaunch }),
}));
// The real picker pulls in the whole Files browser; a stub that "picks" the configured file is enough here.
vi.mock('@client/app/components/Files/EmbeddedFileBrowser', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  const Stub = forwardRef<{ handleOpen: () => void }, { onAdd?: (files: unknown[]) => void }>(({ onAdd }, ref) => {
    useImperativeHandle(ref, () => ({ handleOpen: () => onAdd?.(pickState.file ? [pickState.file] : []) }), [onAdd]);
    return null;
  });
  return { default: Stub };
});

import DirectButton from './DirectButton';
import { DIRECTOR_TOOLS, buildDirectorSystemContext, defaultStudioTimeline } from '@bike4mind/common';

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (children: ReactNode) => <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>;

const composition = { id: 'comp123', brief: { summary: 'A running shoe ad' } } as never;

beforeEach(() => {
  vi.clearAllMocks();
  pickState.file = { id: 'file789', fileName: 'shoe.png' };
  featureState.agentMode = true;
  featureState.orgAgentMode = true;
  featureState.loading = false;
  estimateState.estimate = { credits: 120, partial: false };
  estimateState.unavailable = new Set();
  mockGenerateNewSession.mockResolvedValue({ id: 'session1' });
  mockUpdateComposition.mockResolvedValue({});
});

const openDialog = () => {
  render(wrap(<DirectButton composition={composition} blocked={false} />));
  fireEvent.click(screen.getByTestId('production-direct-btn'));
};

describe('DirectButton', () => {
  it('launches the director agent with the tools, composition id and product photo', async () => {
    openDialog();
    fireEvent.click(screen.getByTestId('production-direct-product-pick-btn'));
    expect(await screen.findByTestId('production-direct-product')).toHaveAttribute('data-file-id', 'file789');
    expect(screen.getByTestId('production-direct-product-upload-btn')).toHaveTextContent('Upload a replacement');
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    const dispatch = setProgrammaticLaunch.mock.calls[0][0];
    expect(dispatch.forceAgent).toBe(true);
    expect(dispatch.sessionId).toBe('session1');
    expect(dispatch.productionCompositionId).toBe('comp123');
    expect(dispatch.requiredTools).toEqual([...DIRECTOR_TOOLS]);
    expect(dispatch.systemContext).toContain('comp123');
    expect(dispatch.promptContent).toContain('Direct this production: A running shoe ad');
    expect(dispatch.promptContent).toContain('file789');
    expect(dispatch.promptContent).toContain('Production id: comp123');
    expect(mockGenerateNewSession).toHaveBeenCalledWith('Direct: A running shoe ad');
    expect(mockNavigate).toHaveBeenCalledWith({
      to: '/studio/productions/$compositionId',
      params: { compositionId: 'comp123' },
      search: { direct: 'session1' },
    });
    await waitFor(() => expect(screen.queryByTestId('production-direct-dialog')).toBeNull());
  });

  it('locks the dialog while the product photo uploads and unlocks it when done', async () => {
    let finish: (file: { id: string; fileName: string }) => void = () => undefined;
    mockUpload.mockReturnValue(new Promise(resolve => (finish = resolve)));
    openDialog();
    const input = screen.getByTestId('production-direct-product-upload-input');
    fireEvent.change(input, { target: { files: [new File(['x'], 'shoe.png', { type: 'image/png' })] } });

    await waitFor(() => expect(screen.getByTestId('production-direct-submit-btn')).toBeDisabled());
    expect(screen.getByTestId('production-direct-cancel-btn')).toBeDisabled();
    fireEvent.keyDown(screen.getByTestId('production-direct-dialog'), { key: 'Escape' });
    expect(screen.getByTestId('production-direct-dialog')).toBeInTheDocument();

    finish({ id: 'file555', fileName: 'shoe.png' });
    await waitFor(() => expect(screen.getByTestId('production-direct-submit-btn')).toBeEnabled());
    expect(screen.getByTestId('production-direct-product')).toHaveAttribute('data-file-id', 'file555');
  });

  it('omits the product line when none is picked and clears a picked one', async () => {
    openDialog();
    fireEvent.click(screen.getByTestId('production-direct-product-pick-btn'));
    fireEvent.click(await screen.findByTestId('production-direct-product-remove-btn'));
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].promptContent).not.toContain('Product photo');
  });

  it('names the brand kit product when none is picked, so a re-direct does not ask for one', async () => {
    render(
      wrap(
        <DirectButton
          composition={
            { id: 'comp123', brief: { summary: 'Again' }, brandKit: { productFileIds: ['kit456'] } } as never
          }
          blocked={false}
        />
      )
    );
    fireEvent.click(screen.getByTestId('production-direct-btn'));
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].promptContent).toContain(
      'Product photo: already in the brand kit (kit456)'
    );
  });

  const authoredShots = [
    { id: 'shot-1', title: 'Hook', prompt: 'A runner at dawn', voiceLine: 'Start strong.', fileIds: ['take1'] },
    { id: 'shot-2', title: 'Product', prompt: 'The shoe on wet asphalt', fileIds: [] },
  ];
  const starterShots = [
    { id: 'shot-1', title: 'Hook', intent: 'Grab attention', fileIds: [] },
    { id: 'shot-2', title: 'Product', intent: 'Show the product', fileIds: [] },
  ];

  const redirect = (summary: string, typed?: string, shots: readonly object[] = authoredShots) => {
    render(wrap(<DirectButton composition={{ id: 'comp123', brief: { summary }, shots } as never} blocked={false} />));
    fireEvent.click(screen.getByTestId('production-direct-btn'));
    if (typed !== undefined) {
      fireEvent.change(screen.getByTestId('production-direct-brief-input'), { target: { value: typed } });
    }
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));
  };

  it('says a new brief replaces the current ad when the production already has shots', async () => {
    redirect('A running shoe ad', 'A bright gym ad for a water bottle');

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].promptContent).toContain(
      'It already has 2 shots from an earlier brief. This brief replaces that ad'
    );
    expect(setProgrammaticLaunch.mock.calls[0][0].promptContent).toContain('applies to this message only');
  });

  it("does not treat a template's starter shots as an earlier ad", async () => {
    redirect('', 'A bright gym ad for a water bottle', starterShots);

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].promptContent).not.toContain('replaces that ad');
  });

  it('does not ask for a new ad when the brief is the saved one', async () => {
    redirect('A running shoe ad');

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].promptContent).not.toContain('replaces that ad');
  });

  it('directs a short film with the film context, no product photo and a film redirect', async () => {
    const timeline = defaultStudioTimeline('short_film', { durationMs: 90_000 });
    const film = {
      id: 'comp123',
      template: 'short_film',
      brief: { summary: 'A lighthouse keeper', tone: 'wistful' },
      brandKit: { productFileIds: ['kit456'] },
      shots: authoredShots,
      timeline,
    };
    render(wrap(<DirectButton composition={film as never} blocked={false} />));
    fireEvent.click(screen.getByTestId('production-direct-btn'));
    expect(screen.queryByTestId('production-direct-product-pick-btn')).toBeNull();
    expect(screen.getByTestId('production-direct-brief-input')).toHaveAttribute(
      'placeholder',
      'A lighthouse keeper finds a message in a bottle addressed to her'
    );
    fireEvent.change(screen.getByTestId('production-direct-brief-input'), { target: { value: 'A new story' } });
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    const dispatch = setProgrammaticLaunch.mock.calls[0][0];
    expect(dispatch.systemContext).toBe(
      buildDirectorSystemContext('comp123', { template: 'short_film', tone: 'wistful', durationMs: 90_000 })
    );
    expect(dispatch.promptContent).not.toContain('Product photo');
    expect(dispatch.promptContent).toContain('This brief replaces that film');
  });

  it('keeps the ad context for an ad production that carries its template and timeline', async () => {
    const ad = {
      id: 'comp123',
      template: 'ad_campaign',
      brief: { summary: 'A running shoe ad' },
      timeline: defaultStudioTimeline('ad_campaign'),
    };
    render(wrap(<DirectButton composition={ad as never} blocked={false} />));
    fireEvent.click(screen.getByTestId('production-direct-btn'));
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].systemContext).toBe(buildDirectorSystemContext('comp123'));
  });

  it('counts a single earlier shot and treats a production with no saved brief as re-briefed', async () => {
    render(
      wrap(
        <DirectButton
          composition={
            {
              id: 'comp123',
              brief: {},
              shots: [
                { id: 'shot-1', title: 'Hook', voiceLine: 'Start strong.' },
                { id: 'shot-2', title: 'Bare' },
              ],
            } as never
          }
          blocked={false}
        />
      )
    );
    fireEvent.click(screen.getByTestId('production-direct-btn'));
    fireEvent.change(screen.getByTestId('production-direct-brief-input'), { target: { value: 'A new ad' } });
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].promptContent).toContain('It already has 1 shot from an earlier');
  });

  it('still mints a uuid nonce without crypto.randomUUID', async () => {
    const realGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    vi.stubGlobal('crypto', { getRandomValues: realGetRandomValues });
    try {
      openDialog();
      fireEvent.click(screen.getByTestId('production-direct-submit-btn'));
      await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
      expect(setProgrammaticLaunch.mock.calls[0][0].dispatchNonce).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps no product when the picker returns nothing', () => {
    pickState.file = null;
    openDialog();
    fireEvent.click(screen.getByTestId('production-direct-product-pick-btn'));
    expect(screen.queryByTestId('production-direct-product')).toBeNull();
  });

  it('closes the dialog on cancel', () => {
    openDialog();
    fireEvent.click(screen.getByTestId('production-direct-cancel-btn'));
    return waitFor(() => expect(screen.queryByTestId('production-direct-dialog')).toBeNull());
  });

  it('shows a generic error when the failure is not an Error', async () => {
    mockGenerateNewSession.mockRejectedValue('nope');
    openDialog();
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Could not start directing. Please try again.'));
  });

  it('requires a brief', () => {
    render(wrap(<DirectButton composition={{ id: 'comp123', brief: {} } as never} blocked={false} />));
    fireEvent.click(screen.getByTestId('production-direct-btn'));
    expect(screen.getByTestId('production-direct-submit-btn')).toBeDisabled();
  });

  it('shows an error and does not launch when the session cannot be created', async () => {
    mockGenerateNewSession.mockRejectedValue(new Error('boom'));
    openDialog();
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('boom'));
    expect(setProgrammaticLaunch).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('production-direct-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('production-direct-submit-btn')).not.toBeDisabled();
  });

  it('is offered and launches with personal Agent Mode off', async () => {
    featureState.agentMode = false;
    openDialog();
    expect(screen.getByTestId('production-direct-btn')).toHaveTextContent('Direct with AI');
    fireEvent.click(screen.getByTestId('production-direct-submit-btn'));
    await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(setProgrammaticLaunch.mock.calls[0][0].forceAgent).toBe(true);
  });

  it('is shown but disabled with a reason while Agent Mode is off org-wide', () => {
    featureState.orgAgentMode = false;
    render(wrap(<DirectButton composition={composition} blocked={false} />));
    const button = screen.getByTestId('production-direct-btn');
    expect(button).toBeDisabled();
    fireEvent.mouseOver(button.parentElement as HTMLElement);
    return waitFor(() =>
      expect(screen.getByText('Agent Mode is turned off for your organization')).toBeInTheDocument()
    );
  });

  it('stays disabled without a reason while settings load', () => {
    featureState.orgAgentMode = false;
    featureState.loading = true;
    render(wrap(<DirectButton composition={composition} blocked={false} />));
    expect(screen.getByTestId('production-direct-btn')).toBeDisabled();
    expect(screen.queryByText('Agent Mode is turned off for your organization')).toBeNull();
  });

  it('takes a custom label and test id for empty-state entry points', () => {
    render(wrap(<DirectButton composition={composition} blocked={false} label="Go" testId="empty-direct-btn" />));
    expect(screen.getByTestId('empty-direct-btn')).toHaveTextContent('Go');
  });

  it('is disabled while the editor cannot save its draft on the way out', () => {
    render(wrap(<DirectButton composition={composition} blocked />));
    expect(screen.getByTestId('production-direct-btn')).toBeDisabled();
  });

  describe('steps and estimate', () => {
    const stepBox = (key: string) => screen.getByTestId(`production-direct-step-${key}-checkbox`);

    it('names every step, with the required ones fixed on, and shows the estimate', () => {
      openDialog();
      for (const key of ['storyboard', 'images', 'timeline']) {
        expect(stepBox(key)).toBeChecked();
        expect(stepBox(key)).toBeDisabled();
      }
      for (const key of ['clips', 'voiceover', 'music', 'soundEffects', 'captions']) {
        expect(stepBox(key)).toBeChecked();
        expect(stepBox(key)).not.toBeDisabled();
      }
      expect(screen.getByTestId('production-direct-estimate')).toHaveTextContent('about 120 credits');
    });

    it('says when the estimate cannot be computed', () => {
      estimateState.estimate = null;
      openDialog();
      expect(screen.getByTestId('production-direct-estimate')).toHaveTextContent('Cost estimate unavailable');
    });

    it('saves the choices on the production before launching and tells the director to skip them', async () => {
      openDialog();
      fireEvent.click(stepBox('voiceover'));
      fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

      await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
      expect(mockUpdateComposition).toHaveBeenCalledWith({
        directorSteps: { clips: true, voiceover: false, music: true, soundEffects: true, captions: true },
      });
      expect(mockUpdateComposition.mock.invocationCallOrder[0]).toBeLessThan(
        mockGenerateNewSession.mock.invocationCallOrder[0]
      );
      expect(setProgrammaticLaunch.mock.calls[0][0].systemContext).toContain('voiceover: false');
      await waitFor(() => expect(screen.queryByTestId('production-direct-dialog')).toBeNull());
    });

    it('does not save when the choices are unchanged', async () => {
      openDialog();
      fireEvent.click(screen.getByTestId('production-direct-submit-btn'));
      await waitFor(() => expect(setProgrammaticLaunch).toHaveBeenCalledTimes(1));
      expect(mockUpdateComposition).not.toHaveBeenCalled();
    });

    it('does not launch when the choices cannot be saved', async () => {
      mockUpdateComposition.mockRejectedValue(new Error('500'));
      openDialog();
      fireEvent.click(stepBox('music'));
      fireEvent.click(screen.getByTestId('production-direct-submit-btn'));

      await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Could not save the steps.'));
      expect(mockGenerateNewSession).not.toHaveBeenCalled();
      expect(screen.getByTestId('production-direct-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('production-direct-submit-btn')).not.toBeDisabled();
    });

    it('disables a step with no usable model', () => {
      estimateState.unavailable = new Set(['clips']);
      openDialog();
      expect(stepBox('clips')).toBeDisabled();
      expect(stepBox('clips')).not.toBeChecked();
    });
  });
});
