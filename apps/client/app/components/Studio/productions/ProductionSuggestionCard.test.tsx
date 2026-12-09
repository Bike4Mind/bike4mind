import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { DIRECTOR_TOOLS, defaultStudioTimeline } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import ProductionSuggestionCard, { useDismissedProductionSuggestions } from './ProductionSuggestionCard';

const { h } = vi.hoisted(() => ({
  h: {
    productionsOpen: true,
    directUnavailable: undefined as string | undefined,
    create: vi.fn(),
    generateNewSession: vi.fn(),
    navigate: vi.fn(),
    setProgrammaticLaunch: vi.fn(),
    toastError: vi.fn(),
    toastSuccess: vi.fn(),
  },
}));

vi.mock('@client/app/components/Studio/useStudioFeature', () => ({
  useStudioFeature: (feature: string) => feature === 'productions' && h.productionsOpen,
}));
vi.mock('./DirectButton', () => ({ useDirectUnavailableReason: () => h.directUnavailable }));
vi.mock('@client/app/hooks/data/studioCompositions', () => ({
  useCreateStudioComposition: () => ({ mutateAsync: h.create }),
}));
vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => h.toastError(...args),
    success: (...args: unknown[]) => h.toastSuccess(...args),
  },
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => h.navigate }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({}) }));
vi.mock('@client/app/utils/sessionsAPICalls', () => ({ generateNewSession: h.generateNewSession }));
vi.mock('@client/app/hooks/data/sessions', () => ({ updateSessionsQueryData: vi.fn() }));
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: (selector: (state: { setProgrammaticLaunch: typeof h.setProgrammaticLaunch }) => unknown) =>
    selector({ setProgrammaticLaunch: h.setProgrammaticLaunch }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (children: ReactNode) => <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>;

const AD_PROMPT = 'Make me a 15s ad for our new running shoe';
const card = () => screen.queryByTestId('production-suggestion-card');

describe('ProductionSuggestionCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.productionsOpen = true;
    h.directUnavailable = undefined;
    useDismissedProductionSuggestions.setState({ dismissedIds: [] });
    h.generateNewSession.mockResolvedValue({ id: 'session1' });
    h.create.mockResolvedValue({
      id: 'comp123',
      template: 'ad_campaign',
      brief: { summary: AD_PROMPT },
      timeline: defaultStudioTimeline('ad_campaign'),
    });
  });

  it('offers the action on a video request', () => {
    render(wrap(<ProductionSuggestionCard prompt={AD_PROMPT} questId="quest1" />));
    expect(card()).toBeTruthy();
  });

  it('stays hidden when Productions is not open to the user', () => {
    h.productionsOpen = false;
    render(wrap(<ProductionSuggestionCard prompt={AD_PROMPT} questId="quest1" />));
    expect(card()).toBeNull();
  });

  it('stays hidden while Agent Mode is off for the organization', () => {
    h.directUnavailable = 'Agent Mode is turned off for your organization';
    render(wrap(<ProductionSuggestionCard prompt={AD_PROMPT} questId="quest1" />));
    expect(card()).toBeNull();
  });

  it('stays hidden while the Agent Mode setting is still loading', () => {
    h.directUnavailable = '';
    render(wrap(<ProductionSuggestionCard prompt={AD_PROMPT} questId="quest1" />));
    expect(card()).toBeNull();
  });

  it('stays hidden on a prompt that is not a video request', () => {
    render(wrap(<ProductionSuggestionCard prompt="Summarize this article" questId="quest1" />));
    expect(card()).toBeNull();
  });

  it('creates a production and starts Direct with the request as the brief', async () => {
    render(wrap(<ProductionSuggestionCard prompt={AD_PROMPT} questId="quest1" />));
    fireEvent.click(screen.getByTestId('production-suggestion-start-btn'));

    await waitFor(() => expect(h.setProgrammaticLaunch).toHaveBeenCalledTimes(1));
    expect(h.create).toHaveBeenCalledWith({
      title: AD_PROMPT,
      template: 'ad_campaign',
      brief: { summary: AD_PROMPT },
    });
    const dispatch = h.setProgrammaticLaunch.mock.calls[0][0];
    expect(dispatch.forceAgent).toBe(true);
    expect(dispatch.sessionId).toBe('session1');
    expect(dispatch.productionCompositionId).toBe('comp123');
    expect(dispatch.requiredTools).toEqual([...DIRECTOR_TOOLS]);
    expect(dispatch.promptContent).toContain(`Direct this production: ${AD_PROMPT}`);
    expect(h.navigate).toHaveBeenCalledWith({
      to: '/studio/productions/$compositionId',
      params: { compositionId: 'comp123' },
      search: { direct: 'session1' },
    });

    const [, options] = h.toastSuccess.mock.calls[0] as [string, { action: { onClick: () => void } }];
    options.action.onClick();
    expect(h.navigate).toHaveBeenLastCalledWith({
      to: '/studio/productions/$compositionId',
      params: { compositionId: 'comp123' },
    });
  });

  it('does not start Direct when the create fails', async () => {
    h.create.mockRejectedValue(new Error('nope'));
    render(wrap(<ProductionSuggestionCard prompt={AD_PROMPT} questId="quest1" />));
    fireEvent.click(screen.getByTestId('production-suggestion-start-btn'));

    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.generateNewSession).not.toHaveBeenCalled();
    expect(h.setProgrammaticLaunch).not.toHaveBeenCalled();
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('hides after dismissal', () => {
    render(wrap(<ProductionSuggestionCard prompt={AD_PROMPT} questId="quest1" />));
    fireEvent.click(screen.getByTestId('production-suggestion-dismiss-btn'));
    expect(card()).toBeNull();
  });
});
