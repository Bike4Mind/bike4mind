import React, { useState } from 'react';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ExploreAudience } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';
import { getBrandName } from '@client/config/general';
import { ExploreListingToggle, EXPLORE_LISTING_COPY } from './ExploreListingToggle';
import type { ExploreListingBlocker } from './ExploreListingSteps';

const exploreFlag = vi.hoisted(() => ({ enabled: true, available: true, publicOpen: false }));
vi.mock('@client/app/hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, ...exploreFlag }),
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
  initialAudience?: ExploreAudience;
  onChangeSpy?: (next: boolean) => void;
};

/** Holds the value the way both sharing surfaces do, so the switch's rollback is observable. */
function Harness({ initialListed = false, initialAudience = 'members', onChangeSpy, ...props }: HarnessProps) {
  const [listed, setListed] = useState(initialListed);
  const [audience, setAudience] = useState(initialAudience);
  return (
    <ExploreListingToggle
      publicId="pub-1"
      blocker={null}
      isOwner
      {...props}
      listed={listed}
      onListedChange={next => {
        onChangeSpy?.(next);
        setListed(next);
      }}
      audience={audience}
      onAudienceChange={setAudience}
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

  it.each([
    [{ kind: 'private' }, "This page is private, so it can't be shown in Explore.", 'Private', false],
    [{ kind: 'not-public' }, "This page isn't public, so it can't be shown in Explore.", 'Not public', false],
    [
      { kind: 'passphrase' },
      "This page has a passphrase, so it can't be shown to everyone in Explore.",
      'Passphrase on',
      true,
    ],
    [
      { kind: 'domain' },
      "Only certain email domains can open this page, so it can't be shown to everyone in Explore.",
      'Email domain only',
      true,
    ],
    [
      { kind: 'unsaved', saveLabel: 'Remove passphrase' },
      'Not saved yet. Click Remove passphrase above to finish.',
      'Not saved yet',
      true,
    ],
  ] satisfies [ExploreListingBlocker, string, string, boolean][])(
    'stays visible but locked for %o, naming the reason and the step in the way',
    (blocker, helper, step, isPublic) => {
      renderToggle({ blocker, onGoToBlocker: vi.fn() });
      expect(toggle().disabled).toBe(true);
      expect(toggle().checked).toBe(false);
      expect(screen.getByTestId('explore-listing-lock')).toBeInTheDocument();
      expect(screen.getByTestId('explore-listing-helper').textContent).toBe(helper);
      expect(screen.getByRole('button', { name: `${step}. Go to this setting` })).toBeInTheDocument();
      const steps = screen.getByTestId('explore-listing-steps');
      expect(steps.querySelector('[aria-current="step"]')).toHaveTextContent(step);
      expect(within(steps).queryByText('Public') !== null).toBe(isPublic);
    }
  );

  it('goes to the setting from the blocking step and from the locked switch, and saves nothing', () => {
    const onGoToBlocker = vi.fn();
    renderToggle({ blocker: { kind: 'passphrase' }, onGoToBlocker });
    fireEvent.click(screen.getByTestId('explore-listing-blocking-step'));
    expect(onGoToBlocker).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('explore-listing-switch-area'));
    expect(onGoToBlocker).toHaveBeenCalledTimes(2);
    expect(toggle().checked).toBe(false);
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('shows no lock, steps or jump once the page can be listed', () => {
    const onGoToBlocker = vi.fn();
    renderToggle({ onGoToBlocker });
    expect(screen.queryByTestId('explore-listing-lock')).toBeNull();
    expect(screen.queryByTestId('explore-listing-steps')).toBeNull();
    fireEvent.click(screen.getByTestId('explore-listing-switch-area'));
    expect(onGoToBlocker).not.toHaveBeenCalled();
  });

  it('drops a held choice once the page stops being eligible', () => {
    const onChangeSpy = vi.fn();
    renderToggle({ publicId: undefined, initialListed: true, blocker: { kind: 'passphrase' }, onChangeSpy });
    expect(onChangeSpy).toHaveBeenCalledWith(false);
    expect(toggle().checked).toBe(false);
  });

  it('shows a saved listing as off while ineligible, but leaves clearing it to the parent', () => {
    const onChangeSpy = vi.fn();
    renderToggle({ initialListed: true, blocker: { kind: 'passphrase' }, onChangeSpy });
    expect(toggle().checked).toBe(false);
    expect(onChangeSpy).not.toHaveBeenCalled();
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('lets only the owner turn it on, with a caption that says why', () => {
    renderToggle({ isOwner: false });
    expect(toggle().disabled).toBe(true);
    expect(screen.getByText(EXPLORE_LISTING_COPY.ownerOnlyHelper)).toBeInTheDocument();
  });

  it('tells a non-owner only that, even when the page is also blocked', () => {
    const onGoToBlocker = vi.fn();
    renderToggle({ isOwner: false, blocker: { kind: 'passphrase' }, onGoToBlocker });
    expect(screen.getByText(EXPLORE_LISTING_COPY.ownerOnlyHelper)).toBeInTheDocument();
    expect(screen.queryByTestId('explore-listing-steps')).toBeNull();
    fireEvent.click(screen.getByTestId('explore-listing-switch-area'));
    expect(onGoToBlocker).not.toHaveBeenCalled();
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

describe('ExploreListingToggle once Explore is open to signed-out visitors', () => {
  const EVERYONE = 'Anyone can find this page in Explore, even without signing in. It shows your name and avatar.';
  const MEMBERS = EXPLORE_LISTING_COPY.membersHelper(getBrandName());
  const helper = () => screen.getByTestId('explore-listing-helper').textContent;
  const note = () => screen.queryByTestId('explore-listing-audience-note');
  const showToEveryone = () => screen.getByTestId('explore-listing-show-to-everyone-btn') as HTMLButtonElement;

  beforeEach(() => {
    exploreFlag.publicOpen = true;
  });
  afterEach(() => {
    exploreFlag.publicOpen = false;
  });

  it('says anyone can find the page before it is turned on, and lists it for everyone', async () => {
    renderToggle();
    expect(helper()).toBe(EVERYONE);
    fireEvent.click(toggle());
    await waitFor(() =>
      expect(apiPatch).toHaveBeenCalledWith('/api/publish/artifacts/pub-1', {
        listedInExplore: true,
        exploreAudience: 'everyone',
      })
    );
    expect(helper()).toBe(EVERYONE);
    expect(note()).toBeNull();
  });

  it('keeps a page listed earlier for signed-in people only, and says so', () => {
    renderToggle({ initialListed: true });
    expect(helper()).toBe(MEMBERS);
    expect(note()).toHaveTextContent("Visitors who aren't signed in can't find it yet.");
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('shows such a page to everyone only when its owner asks', async () => {
    const { invalidate } = renderToggle({ initialListed: true });
    fireEvent.click(showToEveryone());
    expect(showToEveryone().disabled).toBe(true);
    expect(toggle().disabled).toBe(true);
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Now shown to everyone'));
    expect(apiPatch.mock.calls).toEqual([
      ['/api/publish/artifacts/pub-1', { listedInExplore: true, exploreAudience: 'everyone' }],
    ]);
    expect(note()).toBeNull();
    expect(helper()).toBe(EVERYONE);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['explore'] });
  });

  it('keeps the note when showing it to everyone fails', async () => {
    apiPatch.mockRejectedValueOnce(new Error('nope'));
    renderToggle({ initialListed: true });
    fireEvent.click(showToEveryone());
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith("Couldn't update Explore. Try again."));
    expect(helper()).toBe(MEMBERS);
    expect(note()).toBeInTheDocument();
  });

  it('puts the earlier audience back when turning the listing off fails', async () => {
    apiPatch.mockRejectedValueOnce(new Error('nope'));
    renderToggle({ initialListed: true, initialAudience: 'everyone' });
    fireEvent.click(toggle());
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled());
    expect(toggle().checked).toBe(true);
    expect(helper()).toBe(EVERYONE);
    expect(note()).toBeNull();
  });

  it('does not let someone else who manages the page widen its audience', () => {
    renderToggle({ initialListed: true, isOwner: false });
    expect(note()).toBeInTheDocument();
    expect(screen.queryByTestId('explore-listing-show-to-everyone-btn')).toBeNull();
  });

  it('before the first publish only holds the wider audience', () => {
    renderToggle({ publicId: undefined, initialListed: true });
    fireEvent.click(showToEveryone());
    expect(note()).toBeNull();
    expect(apiPatch).not.toHaveBeenCalled();
  });

  it('shows no note on a page that cannot be listed', () => {
    renderToggle({ initialListed: true, blocker: { kind: 'passphrase' } });
    expect(note()).toBeNull();
    expect(helper()).toBe(EXPLORE_LISTING_COPY.blockedHelper({ kind: 'passphrase' }));
  });
});

describe('ExploreListingToggle on a Team page', () => {
  const helper = () => screen.getByTestId('explore-listing-helper').textContent;

  it('names the team that will see the page', () => {
    renderToggle({ team: { name: 'Acme' } });
    expect(screen.getByText('Show to my team in Explore')).toBeInTheDocument();
    expect(helper()).toBe('Members of Acme can find this page in Explore, shown with your name and avatar.');
  });

  it('says "your team" when the name is not known', () => {
    renderToggle({ team: {} });
    expect(helper()).toBe('Members of your team can find this page in Explore, shown with your name and avatar.');
  });

  it('saves only the team listing, on and off, and says so', async () => {
    const { invalidate } = renderToggle({ team: { name: 'Acme' } });
    fireEvent.click(toggle());
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Shown to your team in Explore'));
    fireEvent.click(toggle());
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Removed from Explore'));
    expect(apiPatch.mock.calls).toEqual([
      ['/api/publish/artifacts/pub-1', { listedForTeam: true }],
      ['/api/publish/artifacts/pub-1', { listedForTeam: false }],
    ]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['explore'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['artifact-library'] });
  });

  it('puts the switch back when the save fails', async () => {
    apiPatch.mockRejectedValueOnce(new Error('nope'));
    renderToggle({ team: { name: 'Acme' }, initialListed: true });
    fireEvent.click(toggle());
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith("Couldn't update Explore. Try again."));
    expect(toggle().checked).toBe(true);
  });

  it('lets someone else who manages the page turn it off but not on', () => {
    renderToggle({ team: { name: 'Acme' }, isOwner: false });
    expect(toggle().disabled).toBe(true);
    expect(helper()).toBe("Only the page's owner can add it, because the card shows their name.");
  });

  it('never offers a wider audience', () => {
    exploreFlag.publicOpen = true;
    try {
      renderToggle({ team: { name: 'Acme' }, initialListed: true });
      expect(screen.queryByTestId('explore-listing-audience-note')).toBeNull();
      expect(helper()).toContain('Members of Acme');
    } finally {
      exploreFlag.publicOpen = false;
    }
  });

  it('names Team as a way in on a private page that can be shared with the team', () => {
    renderToggle({ blocker: { kind: 'private' }, teamOffered: true });
    expect(helper()).toBe('This page is private. Share it with your team or make it public to show it in Explore.');
  });
});
