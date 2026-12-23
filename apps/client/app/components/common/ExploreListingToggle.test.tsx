import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';
import { ExploreListingToggle, EXPLORE_LISTING_COPY } from './ExploreListingToggle';

const exploreFlag = vi.hoisted(() => ({ enabled: true, available: true }));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, enabled: exploreFlag.enabled, available: exploreFlag.available }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn().mockResolvedValue({ data: {} }), delete: vi.fn() },
}));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
vi.mock('sonner', () => ({ toast: toastMock }));

import { api } from '@client/app/contexts/ApiContext';
const apiPatch = api.patch as unknown as ReturnType<typeof vi.fn>;

const appTheme = extendTheme({ ...getThemeConfig() });

type HarnessProps = Partial<React.ComponentProps<typeof ExploreListingToggle>> & {
  initialListed?: boolean;
  onChangeSpy?: (next: boolean) => void;
};

/** Holds the value the way both sharing surfaces do, so the switch's rollback is observable. */
function Harness({ initialListed = false, onChangeSpy, ...props }: HarnessProps) {
  const [listed, setListed] = useState(initialListed);
  return (
    <ExploreListingToggle
      publicId="pub-1"
      eligible
      isOwner
      {...props}
      listed={listed}
      onListedChange={next => {
        onChangeSpy?.(next);
        setListed(next);
      }}
    />
  );
}

const renderToggle = (props: HarnessProps = {}) => {
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <Harness {...props} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return { invalidate };
};

const toggle = () => screen.getByTestId('explore-listing-toggle') as HTMLInputElement;

beforeEach(() => {
  apiPatch.mockReset().mockResolvedValue({ data: {} });
  toastMock.success.mockReset();
  toastMock.error.mockReset();
});

describe('ExploreListingToggle', () => {
  it('is off by default, with the label and the helper that says what listing shows', () => {
    renderToggle();
    expect(toggle().checked).toBe(false);
    expect(toggle().disabled).toBe(false);
    expect(screen.getByText('Show in Explore')).toBeInTheDocument();
    expect(
      screen.getByText('Anyone signed in to Bike4Mind can find this page in Explore, shown with your name and avatar.')
    ).toBeInTheDocument();
  });

  it('renders nothing while Explore is switched off', () => {
    Object.assign(exploreFlag, { enabled: false, available: false });
    try {
      renderToggle();
      expect(screen.queryByTestId('explore-listing-toggle')).not.toBeInTheDocument();
    } finally {
      Object.assign(exploreFlag, { enabled: true, available: true });
    }
  });

  it('stays available to an admin seeding Explore while it is switched off', () => {
    Object.assign(exploreFlag, { enabled: false, available: true });
    try {
      renderToggle();
      expect(toggle()).toBeInTheDocument();
    } finally {
      Object.assign(exploreFlag, { enabled: true, available: true });
    }
  });

  it('saves on and says so', async () => {
    const { invalidate } = renderToggle();
    fireEvent.click(toggle());
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: true })
    );
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Listed in Explore'));
    expect(toggle().checked).toBe(true);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['artifact-library'] });
  });

  it('saves off and says so', async () => {
    renderToggle({ initialListed: true });
    expect(toggle().checked).toBe(true);
    fireEvent.click(toggle());
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: false })
    );
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Removed from Explore'));
    expect(toggle().checked).toBe(false);
  });

  it('rolls back a failed save and shows the server reason', async () => {
    apiPatch.mockRejectedValueOnce(
      Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { data: { error: 'This page changed while it was being updated. Please try again.' } },
      })
    );
    const onChangeSpy = vi.fn();
    renderToggle({ onChangeSpy });
    fireEvent.click(toggle());
    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith('This page changed while it was being updated. Please try again.')
    );
    expect(onChangeSpy.mock.calls).toEqual([[true], [false]]);
    expect(toggle().checked).toBe(false);
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('before the first publish only holds the choice', () => {
    const onChangeSpy = vi.fn();
    renderToggle({ publicId: undefined, onChangeSpy });
    fireEvent.click(toggle());
    expect(onChangeSpy).toHaveBeenCalledWith(true);
    expect(toggle().checked).toBe(true);
    expect(apiPatch).not.toHaveBeenCalled();
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('stays visible but disabled at 55% opacity on a private or gated page, with the swapped helper', () => {
    renderToggle({ eligible: false });
    expect(toggle().disabled).toBe(true);
    expect(toggle().checked).toBe(false);
    expect(screen.getByText(EXPLORE_LISTING_COPY.ineligibleHelper)).toBeInTheDocument();
    expect(screen.queryByText(EXPLORE_LISTING_COPY.helper)).toBeNull();
    expect(getComputedStyle(screen.getByTestId('explore-listing-control')).opacity).toBe('0.55');
  });

  it('drops a held choice once the page stops being eligible', () => {
    const onChangeSpy = vi.fn();
    renderToggle({ publicId: undefined, initialListed: true, eligible: false, onChangeSpy });
    expect(onChangeSpy).toHaveBeenCalledWith(false);
    expect(toggle().checked).toBe(false);
  });

  it('shows a saved listing as off while ineligible, but leaves clearing it to the parent', () => {
    const onChangeSpy = vi.fn();
    renderToggle({ initialListed: true, eligible: false, onChangeSpy });
    expect(toggle().checked).toBe(false);
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('lets only the owner turn it on, with a caption that says why', () => {
    renderToggle({ isOwner: false });
    expect(toggle().disabled).toBe(true);
    expect(screen.getByText(EXPLORE_LISTING_COPY.ownerOnlyHelper)).toBeInTheDocument();
  });

  it('lets someone else who manages the page turn a listing off', async () => {
    renderToggle({ isOwner: false, initialListed: true });
    expect(toggle().disabled).toBe(false);
    fireEvent.click(toggle());
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', { listedInExplore: false })
    );
  });

  it('is disabled while the surrounding dialog is busy', () => {
    renderToggle({ disabled: true });
    expect(toggle().disabled).toBe(true);
  });

  it('keeps the switch from shrinking beside the long helper text on a narrow viewport', () => {
    renderToggle();
    expect(getComputedStyle(screen.getByTestId('explore-listing-switch')).flexShrink).toBe('0');
    const textColumn = getComputedStyle(screen.getByTestId('explore-listing-text'));
    expect(textColumn.flexGrow).toBe('1');
    expect(textColumn.minWidth).toBe('0px');
  });
});
