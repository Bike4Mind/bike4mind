import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ModelInfo } from '@bike4mind/common';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const { state } = vi.hoisted(() => ({
  state: {
    signupGrantCredits: 100 as number | undefined,
    organizationId: null as string | null,
    freeToRun: false,
    hold: null as number | null,
  },
}));

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (value: { model: string; organizationId: string | null }) => unknown) =>
    selector({ model: 'model-a', organizationId: state.organizationId }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({
  useGetSettingsValue: (key: string) => (key === 'signupGrantInitialCredits' ? state.signupGrantCredits : undefined),
  useSettingsFromServer: () => ({
    data: [{ settingName: 'signupGrantInitialCredits', settingValue: state.signupGrantCredits }],
  }),
}));
vi.mock('./SignupGrantStatus', () => ({ default: () => <div data-testid="signup-grant-status" /> }));
vi.mock('@client/app/hooks/useEffectiveCredits', () => ({ useEffectiveCredits: () => 1000 }));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({
    data: [
      {
        id: 'model-a',
        name: 'Model A',
        type: 'text',
        freeToRun: state.freeToRun,
        backend: 'openai',
        pricing: { 1000000: { input: 0.000001, output: 0.000004 } },
      },
    ],
  }),
}));
vi.mock('@client/app/hooks/useSelectedModelCreditEstimate', async () => {
  const { modelAnswerCost } = await import('@client/app/utils/creditEstimate');
  return {
    useSelectedModelCreditEstimate: () => ({
      answer: modelAnswerCost({
        id: 'model-a',
        name: 'Model A',
        type: 'text',
        freeToRun: state.freeToRun,
        backend: 'openai',
        pricing: { 1000000: { input: 0.000001, output: 0.000004 } },
      } as ModelInfo),
      admissionCredits: state.hold,
    }),
  };
});
import CreditsExplanation from './CreditsExplanation';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderModal = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <CreditsExplanation />
    </CssVarsProvider>
  );

describe('CreditsExplanation', () => {
  beforeEach(() => {
    state.signupGrantCredits = 100;
    state.organizationId = null;
    state.freeToRun = false;
    state.hold = null;
  });

  it('explains that free models do not use credits', () => {
    state.freeToRun = true;
    renderModal();
    expect(screen.getByTestId('credits-explanation-answers')).toHaveTextContent("This model doesn't use credits");
    expect(screen.queryByText(/based on a typical answer/i)).toBeNull();
  });

  it('hides the no-card sentence when no free credits are configured', () => {
    state.signupGrantCredits = 0;
    renderModal();
    expect(screen.queryByText(/require no card/)).toBeNull();
    expect(screen.getByText(/Your chats and files remain yours/)).toBeInTheDocument();
  });

  it('hides the no-card sentence when an organization pays', () => {
    state.organizationId = 'org-1';
    renderModal();
    expect(screen.queryByText(/require no card/)).toBeNull();
  });

  it('explains credits inline without putting another dialog in front of buying', () => {
    renderModal();
    expect(screen.getByTestId('credits-explanation')).toBeInTheDocument();
    expect(screen.getByTestId('credits-explanation-answers')).toHaveTextContent(/typical answers left/);
    expect(screen.getByText(/Free starting credits require no card/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('does not promise answers when the balance is below the chat credit hold', () => {
    state.hold = 5_000;
    renderModal();
    expect(screen.getByTestId('credits-explanation-answers')).toHaveTextContent('Less than 1 typical answer left');
  });

  it('shows the personal signup-grant status on the personal account', () => {
    renderModal();
    expect(screen.getByTestId('signup-grant-status')).toBeInTheDocument();
  });

  it('hides the personal signup-grant status while a team is the payer', () => {
    state.organizationId = 'org-1';
    renderModal();
    expect(screen.queryByTestId('signup-grant-status')).not.toBeInTheDocument();
  });
});
