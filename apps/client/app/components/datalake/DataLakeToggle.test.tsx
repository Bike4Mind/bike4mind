import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import DataLakeToggle from './DataLakeToggle';
import useDataLakeMode from '@client/app/hooks/useDataLakeMode';

const { isFeatureEnabled, setCurrentSession, updateSession, toastError } = vi.hoisted(() => ({
  isFeatureEnabled: vi.fn(() => true),
  setCurrentSession: vi.fn(),
  updateSession: vi.fn(),
  toastError: vi.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for ISessionDocument
let currentSession: any = { id: 's1', name: 'Chat', forceKnowledgeRetrieval: false };
let authedSettingsLoaded = true;

vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled, authedSettingsLoaded }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSession, setCurrentSession }),
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useUpdateSession: () => ({ mutate: updateSession }),
}));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (ui: React.ReactNode) => render(<CssVarsProvider theme={appTheme}>{ui}</CssVarsProvider>);

describe('DataLakeToggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isFeatureEnabled.mockReturnValue(true);
    authedSettingsLoaded = true;
    currentSession = { id: 's1', name: 'Chat', forceKnowledgeRetrieval: false };
    useDataLakeMode.setState({ enabled: false, seededSessionId: 's1' });
  });

  it('renders when the flag is on and a session exists', () => {
    wrap(<DataLakeToggle />);
    expect(screen.getByTestId('datalake-mode-toggle')).toBeInTheDocument();
  });

  it('turning on: updates store, optimistically updates the session, and persists', () => {
    wrap(<DataLakeToggle />);
    fireEvent.click(screen.getByTestId('datalake-mode-toggle'));
    expect(useDataLakeMode.getState().enabled).toBe(true);
    expect(setCurrentSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1', forceKnowledgeRetrieval: true })
    );
    expect(updateSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1', forceKnowledgeRetrieval: true }),
      expect.objectContaining({ onError: expect.any(Function) })
    );
  });

  it('renders nothing once mode is on - the tree close (X) button is the off-switch', () => {
    useDataLakeMode.setState({ enabled: true, seededSessionId: 's1' });
    const { container } = wrap(<DataLakeToggle />);
    expect(container).toBeEmptyDOMElement();
  });

  it('rolls back the optimistic toggle when persistence fails', () => {
    updateSession.mockImplementationOnce((_session: unknown, opts?: { onError?: () => void }) => opts?.onError?.());
    wrap(<DataLakeToggle />);
    fireEvent.click(screen.getByTestId('datalake-mode-toggle'));
    expect(updateSession).toHaveBeenCalled();
    // setCurrentSession is called twice: optimistic (forceKnowledgeRetrieval: true), then the rollback
    // to the original pre-toggle session - assert the last call is the reverted one.
    expect(setCurrentSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 's1', forceKnowledgeRetrieval: false })
    );
    expect(toastError).toHaveBeenCalled();
    expect(useDataLakeMode.getState().enabled).toBe(false); // rolled back from the optimistic true
  });

  it('renders nothing when the admin flag is off', () => {
    isFeatureEnabled.mockReturnValue(false);
    const { container } = wrap(<DataLakeToggle />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders on /new (no session) and toggling flips the store without persisting', () => {
    currentSession = null;
    wrap(<DataLakeToggle />);
    fireEvent.click(screen.getByTestId('datalake-mode-toggle'));
    expect(useDataLakeMode.getState().enabled).toBe(true);
    expect(updateSession).not.toHaveBeenCalled();
  });
  describe('before the authed admin settings land', () => {
    beforeEach(() => {
      authedSettingsLoaded = false;
      // EnableDataLakes is not publicSafe: until the authed fetch lands it reads as its default, false.
      isFeatureEnabled.mockReturnValue(false);
    });

    it('holds the pill height with a hidden placeholder instead of rendering nothing', () => {
      wrap(<DataLakeToggle />);
      const placeholder = screen.getByTestId('datalake-mode-toggle-placeholder');
      expect(placeholder).toHaveAttribute('aria-hidden', 'true');
      expect(getComputedStyle(placeholder).height).toBe('32px');
      expect(screen.queryByTestId('datalake-mode-toggle')).not.toBeInTheDocument();
    });

    it('swaps the placeholder for the pill once the flag arrives on', () => {
      const { rerender } = wrap(<DataLakeToggle />);
      authedSettingsLoaded = true;
      isFeatureEnabled.mockReturnValue(true);
      rerender(
        <CssVarsProvider theme={appTheme}>
          <DataLakeToggle />
        </CssVarsProvider>
      );
      expect(screen.queryByTestId('datalake-mode-toggle-placeholder')).not.toBeInTheDocument();
      expect(getComputedStyle(screen.getByTestId('datalake-mode-toggle')).height).toBe('32px');
    });

    it('drops the placeholder once the flag arrives off', () => {
      const { container, rerender } = wrap(<DataLakeToggle />);
      authedSettingsLoaded = true;
      rerender(
        <CssVarsProvider theme={appTheme}>
          <DataLakeToggle />
        </CssVarsProvider>
      );
      expect(container).toBeEmptyDOMElement();
    });

    it('renders nothing while mode is already on', () => {
      useDataLakeMode.setState({ enabled: true, seededSessionId: 's1' });
      const { container } = wrap(<DataLakeToggle />);
      expect(container).toBeEmptyDOMElement();
    });
  });
});
