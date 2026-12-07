import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import menuItemClasses from '@mui/joy/MenuItem/menuItemClasses';
import { getThemeConfig } from '@client/app/utils/themes';
import DataLakeLakePicker from './DataLakeLakePicker';
import { UNSEARCHABLE_LAKE_REASON } from './lakeRetrievability';
import { DRAFT_LAKE_TOOLTIP } from './lakeVisibility';
import { DATA_LAKES, type ManageableDataLakeConfig } from '@bike4mind/common';

const followEnabled = vi.hoisted(() => vi.fn(() => false));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (features: string[]) =>
    Object.fromEntries(features.map(f => [f, f === 'EnableLakeFollow' ? followEnabled() : false])),
}));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const lake = (over: Partial<ManageableDataLakeConfig> & { id: string; name: string }): ManageableDataLakeConfig =>
  ({
    slug: over.id,
    fileTagPrefix: `${over.id}:`,
    datalakeTag: `datalake:${over.id}`,
    isOwn: true,
    canRebuild: false,
    canManage: true,
    ...over,
  }) as ManageableDataLakeConfig;

const baseProps = {
  isLoading: false,
  isError: false,
  onRetry: vi.fn(),
  selectedLakeIds: [] as string[],
  onChange: vi.fn(),
  lakeFileCounts: {} as Record<string, number>,
  totalFileCount: 0,
};

const renderPicker = (props: Partial<React.ComponentProps<typeof DataLakeLakePicker>> = {}) => {
  const result = render(
    <Wrapper>
      <DataLakeLakePicker {...baseProps} lakes={[]} {...props} />
    </Wrapper>
  );
  return result;
};

/** The list lives behind the trigger, so every list assertion opens the menu first. */
const openMenu = () => fireEvent.click(screen.getByTestId('datalake-lake-picker-btn'));

describe('DataLakeLakePicker - the no-lake scope', () => {
  const lakes = [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })];

  it('names the empty-but-deliberate scope as its own state, never as all lakes', () => {
    // These two are opposites - ground on everything vs ground on nothing - and both arrive here
    // as an empty selection. Showing the second as the first tells a user their chat is reading
    // the whole corpus when it is reading none of it.
    renderPicker({ lakes, selectedLakeIds: [], noLakeScope: true, totalFileCount: 170 });

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('No data lakes');
    expect(screen.getByTestId('datalake-lake-picker-label')).not.toHaveTextContent('All data lakes');
  });

  it('prints no file count for it, since every lake file is out of scope', () => {
    // totalFileCount is the all-lakes figure; borrowing it here would put "170" beside a scope
    // that reaches nothing.
    renderPicker({ lakes, selectedLakeIds: [], noLakeScope: true, totalFileCount: 170 });

    expect(screen.queryByTestId('datalake-lake-picker-count')).not.toBeInTheDocument();
  });

  it('leaves every lake unticked, so the menu agrees with the trigger', () => {
    renderPicker({ lakes, selectedLakeIds: [], noLakeScope: true });
    openMenu();

    lakes.forEach(l =>
      expect(screen.getByTestId(`datalake-lake-picker-lake-${l.id}`)).not.toHaveClass(menuItemClasses.selected)
    );
  });
});

describe('DataLakeLakePicker', () => {
  beforeEach(() => followEnabled.mockReturnValue(false));

  it('lists the caller lakes with an honest count, so the surface can answer "do I have any?"', () => {
    renderPicker({
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
      lakeFileCounts: { 'datalake:a': 128 },
      totalFileCount: 170,
    });
    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('2 lakes, 170 files');
    expect(screen.queryByTestId('datalake-lake-picker-count')).not.toBeInTheDocument();
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-lake-a')).toHaveTextContent('Research Corpus');
    expect(screen.getByTestId('datalake-lake-picker-lake-a')).toHaveTextContent('128');
  });

  it('selects a lake, and returns to the all-lakes scope when the last one is unticked', () => {
    const onChange = vi.fn();
    const lakes = [lake({ id: 'a', name: 'Research Corpus' })];
    const { unmount } = renderPicker({ onChange, lakes });

    openMenu();
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-a'));
    expect(onChange).toHaveBeenCalledWith(['a']);
    unmount();

    renderPicker({ onChange, lakes, selectedLakeIds: ['a'] });
    openMenu();
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-a'));
    // The empty set is the explicit all-lakes scope, not an absence of choice.
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(screen.queryByTestId('datalake-lake-picker-all')).not.toBeInTheDocument();
  });

  it('adds to the selection rather than replacing it, so a second lake joins the first', () => {
    const onChange = vi.fn();
    renderPicker({
      onChange,
      selectedLakeIds: ['a'],
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
    });

    openMenu();
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-b'));
    expect(onChange).toHaveBeenCalledWith(['a', 'b']);
  });

  it('untoggles an already-selected lake, leaving the rest of the set intact', () => {
    const onChange = vi.fn();
    renderPicker({
      onChange,
      selectedLakeIds: ['a', 'b'],
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
    });

    openMenu();
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-a'));
    expect(onChange).toHaveBeenCalledWith(['b']);
  });

  // Without the defaultMuiPrevented opt-out, MUI's useMenuItem dispatches `close` after the
  // row's own handler, so picking a second lake would mean reopening the menu for every one.
  // This is the test that fails if a Joy upgrade changes that opt-out.
  it('stays open while lakes are ticked, so a set can be built in one visit', () => {
    const onChange = vi.fn();
    renderPicker({
      onChange,
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
    });

    openMenu();
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-a'));

    expect(screen.getByTestId('datalake-lake-picker-menu')).toBeInTheDocument();
    // Reachable without reopening - the row the user would tick next.
    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-b'));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('checks the rows in the active set and only those', () => {
    renderPicker({
      selectedLakeIds: ['a'],
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
    });
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-check-a')).toBeChecked();
    expect(screen.getByTestId('datalake-lake-picker-check-b')).not.toBeChecked();
  });

  it('counts the lakes on the trigger past one, and withholds the file count it cannot source', () => {
    renderPicker({
      selectedLakeIds: ['a', 'b'],
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
      lakeFileCounts: { 'datalake:a': 128, 'datalake:b': 40 },
      totalFileCount: 170,
    });

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('2 lakes');
    // NOT 168: summing per-lake counts double-counts a file that sits in both, and the all-lakes
    // total (170) describes a wider scope than the one selected. Neither is the answer, so the
    // control naming the scope prints no number at all.
    expect(screen.queryByTestId('datalake-lake-picker-count')).not.toBeInTheDocument();
  });

  it('still names the single lake rather than counting it, since the name is the useful fact', () => {
    renderPicker({
      selectedLakeIds: ['a'],
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
    });

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('Research Corpus');
  });

  it('ignores a selected id whose lake the caller can no longer reach', () => {
    // An archived or revoked lake drops out of the list; honouring its id would leave the trigger
    // claiming a scope retrieval has already filtered away (see tagsForLakeIds).
    renderPicker({ selectedLakeIds: ['a', 'gone'], lakes: [lake({ id: 'a', name: 'Research Corpus' })] });

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('Research Corpus');
  });

  it('names the scoped lake on the trigger, so the current scope reads without opening the menu', () => {
    renderPicker({
      selectedLakeIds: ['a'],
      lakes: [lake({ id: 'a', name: 'Research Corpus' })],
      lakeFileCounts: { 'datalake:a': 128 },
      totalFileCount: 170,
    });

    const trigger = screen.getByTestId('datalake-lake-picker-btn');
    expect(trigger).toHaveTextContent('Research Corpus');
    // The scoped lake's own count, not the all-lakes total.
    expect(screen.getByTestId('datalake-lake-picker-count')).toHaveTextContent('(128 files)');
  });

  it('renders a retry instead of an empty list when the read failed, and withholds the lake count', () => {
    const onRetry = vi.fn();
    // An empty list beside a "create your first lake" tree is exactly the lie #1645 removed.
    renderPicker({ isError: true, onRetry, lakes: undefined });
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-error')).toBeInTheDocument();
    // The file total is its own figure; it is the lake count that is unknown here.
    expect(screen.getByTestId('datalake-lake-picker-btn')).not.toHaveTextContent(/\d+ lakes?/);
    fireEvent.click(screen.getByTestId('datalake-lake-picker-retry-btn'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('withholds the lake count while loading, so it never reads as a confident zero', () => {
    renderPicker({ isLoading: true, lakes: undefined });
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-loading')).toBeInTheDocument();
    // The file total is its own figure; it is the lake count that is unknown here.
    expect(screen.getByTestId('datalake-lake-picker-btn')).not.toHaveTextContent(/\d+ lakes?/);
  });

  it('marks a lake owned by someone else, so an admin cannot mistake it for their own', () => {
    renderPicker({
      lakes: [
        lake({ id: 'a', name: 'Mine' }),
        lake({ id: 'b', name: 'Theirs', isOwn: false, ownerDisplayName: 'Dana' }),
      ],
    });
    openMenu();

    expect(screen.queryByTestId('datalake-lake-picker-owner-icon-a')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-lake-picker-owner-icon-b')).toBeInTheDocument();
  });

  it('gives the owner marker an accessible name without an svg title', () => {
    renderPicker({
      lakes: [
        lake({ id: 'b', name: 'Theirs', isOwn: false, ownerDisplayName: 'Dana' }),
        lake({ id: 'c', name: 'Unknown', isOwn: false }),
      ],
    });
    openMenu();

    const named = screen.getByRole('img', { name: 'Owned by Dana' });
    expect(named.querySelector('title')).toBeNull();
    const fallback = screen.getByRole('img', { name: 'Owned by another user' });
    expect(fallback.querySelector('title')).toBeNull();
  });

  it('names the unit on every count, so a file count never reads as a lake count', () => {
    renderPicker({
      lakes: [lake({ id: 'a', name: 'Mine' }), lake({ id: 'b', name: 'Also mine' })],
      lakeFileCounts: { 'datalake:a': 1 },
      totalFileCount: 255,
    });

    expect(screen.getByTestId('datalake-lake-picker-label')).toHaveTextContent('2 lakes, 255 files');
    openMenu();
    expect(screen.getByTestId('datalake-lake-picker-group-own')).toHaveTextContent('files');
    expect(screen.getByLabelText('1 file')).toHaveTextContent('1');
  });

  it('groups lakes by owner, own first, then other owners by name, unresolved owners last', () => {
    renderPicker({
      lakes: [
        lake({ id: 'z', name: 'Fallback', isOwn: false }),
        lake({ id: 'b', name: 'Zed test lake', isOwn: false, ownerDisplayName: 'Zed', ownerUserId: 'u-zed' }),
        lake({ id: 'a', name: 'Mine' }),
        lake({
          id: 'c',
          name: 'Dana corpus',
          isOwn: false,
          ownerDisplayName: 'Dana',
          ownerUserId: 'u-dana',
          ownerUsername: 'dana',
        }),
        lake({
          id: 'd',
          name: 'Dana notes',
          isOwn: false,
          ownerDisplayName: 'Dana',
          ownerUserId: 'u-dana',
          ownerUsername: 'dana',
        }),
      ],
    });
    openMenu();

    const order = screen
      .getAllByTestId(/^datalake-lake-picker-(group-.+|lake-[a-z])$/)
      .map(el => el.getAttribute('data-testid')?.replace('datalake-lake-picker-', ''));
    expect(order).toEqual([
      'group-own',
      'lake-a',
      'group-owner:u-dana',
      'lake-c',
      'lake-d',
      'group-owner:u-zed',
      'lake-b',
      'group-unknown',
      'lake-z',
    ]);
    // Headers stay out of the menu's arrow-key order.
    expect(screen.getByTestId('datalake-lake-picker-group-own')).toHaveAttribute('role', 'none');
    // A display name only one owner holds gets no username suffix.
    expect(screen.getByTestId('datalake-lake-picker-group-owner:u-dana')).not.toHaveTextContent('(');
  });

  it('groups by access reason, like the manager nav, when the follow setting is on and the list carries one', () => {
    followEnabled.mockReturnValue(true);
    renderPicker({
      lakes: [
        lake({ id: 'f', name: 'Followed', isOwn: false, ownerDisplayName: 'Zed', accessReason: 'followed' }),
        lake({ id: 'o', name: 'Org lake', isOwn: false, ownerDisplayName: 'Dana', accessReason: 'organization' }),
        lake({ id: 'a', name: 'Mine', accessReason: 'owner' }),
      ],
    });
    openMenu();

    const order = screen
      .getAllByTestId(/^datalake-lake-picker-(group-.+|lake-[a-z])$/)
      .map(el => el.getAttribute('data-testid')?.replace('datalake-lake-picker-', ''));
    expect(order).toEqual(['group-mine', 'lake-a', 'group-shared', 'lake-o', 'group-following', 'lake-f']);
    expect(screen.getByTestId('datalake-lake-picker-group-following')).toHaveTextContent('Following');
  });

  it('keeps the owner groups for a list with access reasons while the follow setting is off', () => {
    followEnabled.mockReturnValue(false);
    renderPicker({
      lakes: [
        lake({ id: 'f', name: 'Followed', isOwn: false, ownerDisplayName: 'Zed', accessReason: 'followed' }),
        lake({ id: 'a', name: 'Mine', accessReason: 'owner' }),
      ],
    });
    openMenu();

    expect(screen.queryByTestId('datalake-lake-picker-group-mine')).toBeNull();
    expect(screen.queryByTestId('datalake-lake-picker-group-following')).toBeNull();
    expect(screen.getByTestId('datalake-lake-picker-group-own')).toBeInTheDocument();
  });

  it('separates two owners who share a display name, telling them apart by username', () => {
    renderPicker({
      lakes: [
        lake({
          id: 'c',
          name: 'Corpus',
          isOwn: false,
          ownerDisplayName: 'Dana',
          ownerUserId: 'u-1',
          ownerUsername: 'dana7',
        }),
        lake({
          id: 'd',
          name: 'Notes',
          isOwn: false,
          ownerDisplayName: 'Dana',
          ownerUserId: 'u-2',
          ownerUsername: 'dana42',
        }),
      ],
    });
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-group-owner:u-1')).toHaveTextContent('Owned by Dana (dana7)');
    expect(screen.getByTestId('datalake-lake-picker-group-owner:u-2')).toHaveTextContent('Owned by Dana (dana42)');
    const order = screen
      .getAllByTestId(/^datalake-lake-picker-(group-.+|lake-[a-z])$/)
      .map(el => el.getAttribute('data-testid')?.replace('datalake-lake-picker-', ''));
    expect(order).toEqual(['group-owner:u-2', 'lake-d', 'group-owner:u-1', 'lake-c']);
  });

  it('drops a group whose lakes the filter hides', () => {
    renderPicker({
      lakes: [
        ...Array.from({ length: 7 }, (_, i) => lake({ id: `m${i}`, name: `Mine ${i}` })),
        lake({ id: 'b', name: 'Theirs', isOwn: false, ownerDisplayName: 'Dana' }),
      ],
    });
    openMenu();
    fireEvent.change(screen.getByTestId('datalake-lake-picker-search'), { target: { value: 'theirs' } });

    expect(screen.queryByTestId('datalake-lake-picker-group-own')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-lake-picker-group-owner:Dana')).toBeInTheDocument();
  });

  it('only offers the filter box once the list is long enough to need one', () => {
    const few = Array.from({ length: 7 }, (_, i) => lake({ id: `l${i}`, name: `Lake ${i}` }));
    const { unmount } = renderPicker({ lakes: few });
    openMenu();
    expect(screen.queryByTestId('datalake-lake-picker-search')).not.toBeInTheDocument();
    unmount();

    renderPicker({ lakes: [...few, lake({ id: 'l7', name: 'Lake 7' })] });
    openMenu();
    expect(screen.getByTestId('datalake-lake-picker-search')).toBeInTheDocument();
  });

  it('shows the filter box for a short list too when Create sits beside it', () => {
    renderPicker({ lakes: [lake({ id: 'a', name: 'Mine' })], onCreate: vi.fn() });
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-search')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-lake-picker-create-btn').closest('li')).toBe(
      screen.getByTestId('datalake-lake-picker-search').closest('li')
    );
  });

  it('offers Create and Discover from the lake list, the only home Discover has (#1943)', () => {
    const onCreate = vi.fn();
    const onDiscover = vi.fn();
    renderPicker({ lakes: [lake({ id: 'a', name: 'Mine' })], onCreate, onDiscover });

    openMenu();
    fireEvent.click(screen.getByTestId('datalake-lake-picker-discover-btn'));
    expect(onDiscover).toHaveBeenCalledTimes(1);
    // Icon buttons beside the filter, not rows: each closes the list itself.
    expect(screen.queryByTestId('datalake-lake-picker-search')).not.toBeInTheDocument();

    openMenu();
    fireEvent.click(screen.getByTestId('datalake-lake-picker-create-btn'));
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('datalake-lake-picker-search')).not.toBeInTheDocument();
  });

  it('hides Create and Discover when the caller may not use them', () => {
    renderPicker({ lakes: [lake({ id: 'a', name: 'Mine' })] });
    openMenu();

    expect(screen.queryByTestId('datalake-lake-picker-create-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-lake-picker-discover-btn')).not.toBeInTheDocument();
  });

  it('names the zero state after the surface, not after the all-lakes row', () => {
    renderPicker({ lakes: [] });
    openMenu();

    // Reading allLakesLabel ("All data lakes") into the sentence produced the nonsense
    // "No all data lakes yet" on the first-run path.
    expect(screen.getByTestId('datalake-lake-picker-menu')).toHaveTextContent('No data lakes yet');
    expect(screen.getByTestId('datalake-lake-picker-menu')).not.toHaveTextContent('No all data lakes yet');
  });

  // menuItemListSx reaches these rows through a `[role="menuitem"]` selector and marks the
  // selected one off `.Mui-selected`, so both are load-bearing: a Joy change to either would
  // silently drop the picker's rows back to Joy's neutral defaults.
  it('renders its rows as menuitems, the hook the shared row recipe styles them through', () => {
    renderPicker({
      lakes: [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs' })],
      selectedLakeIds: ['a'],
    });
    openMenu();

    const selected = screen.getByTestId('datalake-lake-picker-lake-a');
    expect(selected).toHaveAttribute('role', 'menuitem');
    expect(selected).toHaveClass(menuItemClasses.selected);
    expect(screen.getByTestId('datalake-lake-picker-lake-b')).not.toHaveClass(menuItemClasses.selected);
  });

  it('leaves the menu chrome off the row recipe, so only real rows pick up the row states', () => {
    const lakes = Array.from({ length: 8 }, (_, i) => lake({ id: `l${i}`, name: `Lake ${i}` }));
    renderPicker({ lakes });
    openMenu();

    // Joy gives a ListItem inside a Menu role="none"; the filter box rides on one, so the
    // [role="menuitem"] rule never reaches it.
    expect(screen.getByTestId('datalake-lake-picker-search').closest('li')).toHaveAttribute('role', 'none');
  });

  it('lets the trigger label inherit the button color, which the themed body-sm default does not', () => {
    renderPicker({ lakes: [lake({ id: 'a', name: 'Research Corpus' })], selectedLakeIds: ['a'] });

    // text.tertiary is the theme's dimmest text tier, a step below the primary scope label.
    const label = screen.getByTestId('datalake-lake-picker-btn').querySelector('p');
    expect(label).toHaveTextContent('Research Corpus');
    // Resolves through the button's own variant color instead of the themed body-sm default.
    const labelColor = label ? getComputedStyle(label).color : '';
    expect(labelColor).toMatch(/variant-outlinedColor/i);
    expect(labelColor).not.toMatch(/text-tertiary/i);
  });
});

describe('DataLakeLakePicker - unsearchable lakes', () => {
  const lakes = [
    lake({ id: 'a', name: 'Mine', retrievable: true }),
    lake({ id: 'b', name: 'Unlabeled' }),
    lake({ id: 'c', name: 'Private', retrievable: false, status: 'active', canPreauthorize: true }),
  ];

  it('marks only an explicit retrievable === false row', () => {
    renderPicker({ lakes });
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-unsearchable-c')).toBeInTheDocument();
    expect(screen.queryByTestId('datalake-lake-picker-unsearchable-a')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-lake-picker-unsearchable-b')).not.toBeInTheDocument();
  });

  it('explains the marker on hover', async () => {
    renderPicker({ lakes });
    openMenu();

    fireEvent.mouseOver(screen.getByTestId('datalake-lake-picker-unsearchable-c'));
    await waitFor(() =>
      expect(screen.getByRole('tooltip')).toHaveTextContent(
        'Chat cannot search this lake with your current access. You can still browse it.'
      )
    );
    expect(UNSEARCHABLE_LAKE_REASON).toBe(
      'Chat cannot search this lake with your current access. You can still browse it.'
    );
  });

  it('keeps an unsearchable row selectable, since selection also scopes the browse tree', () => {
    const onChange = vi.fn();
    renderPicker({ lakes, onChange });
    openMenu();

    fireEvent.click(screen.getByTestId('datalake-lake-picker-lake-c'));
    expect(onChange).toHaveBeenCalledWith(['c']);
  });
});

describe('DataLakeLakePicker - draft marker', () => {
  it('gives a labelled draft the draft reason, not an access reason its owner would misread', async () => {
    renderPicker({ lakes: [lake({ id: 'd', name: 'My draft', status: 'draft', retrievable: false })] });
    openMenu();

    fireEvent.mouseOver(screen.getByTestId('datalake-lake-picker-unsearchable-d'));
    await waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent(DRAFT_LAKE_TOOLTIP));
    expect(screen.getByRole('tooltip')).not.toHaveTextContent(UNSEARCHABLE_LAKE_REASON);
  });

  it('marks draft and status-less user lakes, not built-ins', () => {
    renderPicker({
      lakes: [
        lake({ id: 'd', name: 'Drafty', status: 'draft' }),
        lake({ id: 'a', name: 'Live', status: 'active' }),
        lake({ id: 'n', name: 'Legacy', status: undefined }),
        lake({ id: DATA_LAKES[0].id, name: 'Builtin', status: undefined }),
      ],
    });
    openMenu();

    expect(screen.getByTestId('datalake-lake-picker-draft-chip-d')).toHaveTextContent('Draft');
    expect(screen.queryByTestId('datalake-lake-picker-draft-chip-a')).not.toBeInTheDocument();
    expect(screen.getByTestId('datalake-lake-picker-draft-chip-n')).toBeInTheDocument();
    expect(screen.queryByTestId(`datalake-lake-picker-draft-chip-${DATA_LAKES[0].id}`)).not.toBeInTheDocument();
  });
});

describe('DataLakeLakePicker - refresh on open', () => {
  it('tells the host each time the list opens, and not when it closes', () => {
    const onOpen = vi.fn();
    renderPicker({ onOpen, lakes: [lake({ id: 'a', name: 'Research Corpus' })] });

    openMenu();
    expect(onOpen).toHaveBeenCalledTimes(1);

    openMenu();
    expect(onOpen).toHaveBeenCalledTimes(1);

    openMenu();
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});

describe('DataLakeLakePicker - open page', () => {
  const lakes = [lake({ id: 'a', name: 'Research Corpus' }), lake({ id: 'b', name: 'Design Docs', canManage: false })];

  beforeEach(() => navigate.mockClear());

  it('opens the lake page on the settings sheet for a managed lake, without toggling the row', () => {
    const onChange = vi.fn();
    renderPicker({ lakes, onChange });
    openMenu();

    fireEvent.click(screen.getByTestId('datalake-picker-open-page-a'));

    expect(navigate).toHaveBeenCalledWith({
      to: '/lakes/$lakeId',
      params: { lakeId: 'a' },
      search: { settings: 'settings' },
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('opens the lake page alone for a lake the caller cannot manage', () => {
    renderPicker({ lakes });
    openMenu();

    fireEvent.click(screen.getByTestId('datalake-picker-open-page-b'));

    expect(navigate).toHaveBeenCalledWith({ to: '/lakes/$lakeId', params: { lakeId: 'b' }, search: undefined });
  });

  it('calls onConfigureLake instead of navigating when the host passes it', () => {
    const onConfigureLake = vi.fn();
    renderPicker({ lakes, onConfigureLake });
    openMenu();

    fireEvent.click(screen.getByTestId('datalake-picker-open-page-a'));

    expect(onConfigureLake).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
    expect(navigate).not.toHaveBeenCalled();
  });
});
