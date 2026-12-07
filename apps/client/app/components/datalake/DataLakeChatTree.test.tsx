import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IFabFileDocument } from '@bike4mind/common';
import type { TagNode } from '@client/app/components/Files/Browser/TagView/parseTagNamespace';
import DataLakeChatTree from './DataLakeChatTree';
import { buildTagTree } from '@client/app/components/Files/Browser/TagView/parseTagNamespace';

// DataLakeChatTree's underlying DataLakeTreeView always calls this (cross-tree search, #1693);
// no `source` is passed in these tests so the query stays disabled, but the hook itself still
// needs a stub since these tests render without a QueryClientProvider.
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useGetDataLakeArticles: () => ({ data: undefined, isLoading: false }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const article = {
  id: 'f1',
  fileName: 'Deep Work.pdf',
  tags: [{ name: 'books' }, { name: 'datalake:lake-a' }],
} as unknown as IFabFileDocument;

// breadcrumb ['books'] with an empty tree resolves to a leaf tag, so the file list renders.
const baseProps = {
  tree: [],
  articles: [article],
  breadcrumb: ['books'],
  onNavigate: vi.fn(),
  selectedFileIds: new Set<string>(),
  isLoading: false,
  onAttachFile: vi.fn(),
  onViewFile: vi.fn(),
  canDeleteFile: () => true,
  onDeleteFile: vi.fn(),
};

const renderTree = (props: Partial<React.ComponentProps<typeof DataLakeChatTree>> = {}) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <DataLakeChatTree {...baseProps} {...props} />
    </CssVarsProvider>
  );

describe('DataLakeChatTree file-row actions', () => {
  it('clicking a file row runs the View action and nothing else', () => {
    const onAttachFile = vi.fn();
    const onViewFile = vi.fn();
    const onDeleteFile = vi.fn();
    renderTree({ onAttachFile, onViewFile, onDeleteFile });
    fireEvent.click(screen.getByTestId('datalake-file-f1'));
    expect(onViewFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'f1' }));
    expect(onAttachFile).not.toHaveBeenCalled();
    expect(onDeleteFile).not.toHaveBeenCalled();
  });

  it('opening the actions menu does not also run the row View', () => {
    const onViewFile = vi.fn();
    renderTree({ onViewFile });
    fireEvent.click(screen.getByTestId('datalake-row-menu-btn-f1'));
    // The trigger sits inside the row, so without stopPropagation this would open the file too.
    expect(onViewFile).not.toHaveBeenCalled();
  });

  it('the three-dots menu is the only direct row control', () => {
    renderTree();
    expect(screen.getByTestId('datalake-row-menu-btn-f1')).toBeInTheDocument();
    // No standalone action buttons outside the menu.
    expect(screen.queryByTestId('datalake-attach-btn-f1')).toBeNull();
    expect(screen.queryByTestId('datalake-delete-btn-f1')).toBeNull();
  });

  it('the menu trigger is frameless, not Joy MenuButton default outlined', () => {
    renderTree();
    // Joy's variant modifier classes are a stable public API (unlike its emotion hashes).
    // MenuButton emits its own variant class, so its outlined default would paint a border and
    // a hover fill on top of the plain IconButton slot.
    const trigger = screen.getByTestId('datalake-row-menu-btn-f1');
    expect(trigger.className).toMatch(/MuiMenuButton-variantPlain/);
    expect(trigger.className).not.toMatch(/variantOutlined/);
  });

  it('Add to chat lives in the row menu and calls onAttachFile', () => {
    const onAttachFile = vi.fn();
    renderTree({ onAttachFile });
    fireEvent.click(screen.getByTestId('datalake-row-menu-btn-f1'));
    fireEvent.click(screen.getByTestId('datalake-attach-item-f1'));
    expect(onAttachFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'f1' }));
  });

  it('Remove shows in the menu only when canDeleteFile allows, and calls onDeleteFile', () => {
    const onDeleteFile = vi.fn();
    renderTree({ onDeleteFile });
    fireEvent.click(screen.getByTestId('datalake-row-menu-btn-f1'));
    fireEvent.click(screen.getByTestId('datalake-delete-item-f1'));
    expect(onDeleteFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'f1' }));
  });

  it('hides the Remove item when canDeleteFile returns false', () => {
    renderTree({ canDeleteFile: () => false });
    fireEvent.click(screen.getByTestId('datalake-row-menu-btn-f1'));
    expect(screen.queryByTestId('datalake-delete-item-f1')).toBeNull();
    // The other menu items stay.
    expect(screen.getByTestId('datalake-attach-item-f1')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-view-item-f1')).toBeInTheDocument();
  });

  it('View lives in the row menu and calls onViewFile', () => {
    const onViewFile = vi.fn();
    renderTree({ onViewFile });
    fireEvent.click(screen.getByTestId('datalake-row-menu-btn-f1'));
    fireEvent.click(screen.getByTestId('datalake-view-item-f1'));
    expect(onViewFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'f1' }));
  });
});

describe('DataLakeChatTree chrome slots (#1943)', () => {
  it('gives Create the primary treatment and Manage the secondary one', () => {
    renderTree({ onManage: vi.fn(), onCreateLake: vi.fn() });

    // Joy's variant/color modifier classes are a stable public API (unlike its emotion
    // hashes), so they are the only way to assert visual hierarchy without a snapshot.
    const createBtn = screen.getByTestId('datalake-create-btn');
    expect(createBtn.className).toMatch(/MuiButton-variantSolid/);
    expect(createBtn.className).toMatch(/MuiButton-colorPrimary/);

    const manageBtn = screen.getByTestId('datalake-manage-btn');
    expect(manageBtn.className).toMatch(/MuiButton-variantOutlined/);
    expect(manageBtn.className).toMatch(/MuiButton-colorNeutral/);
  });

  it('wires each footer button to its own handler', () => {
    const onManage = vi.fn();
    const onCreateLake = vi.fn();
    renderTree({ onManage, onCreateLake });

    fireEvent.click(screen.getByTestId('datalake-create-btn'));
    expect(onCreateLake).toHaveBeenCalledTimes(1);
    expect(onManage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('datalake-manage-btn'));
    expect(onManage).toHaveBeenCalledTimes(1);
  });

  it('advertises drag-to-ingest at rest, which the drop overlay alone cannot do', () => {
    renderTree({ dropHint: 'Drag files here to add' });
    expect(screen.getByTestId('datalake-drop-hint')).toHaveTextContent(/drag files here to add/i);
  });

  it('renders the sub-header between the title bar and the search toolbar', () => {
    renderTree({ subHeader: <div data-testid="sub-header" /> });

    const subHeader = screen.getByTestId('sub-header');
    const search = screen.getByTestId('datalake-search');
    expect(subHeader.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('prefers the host empty slot over the bare "No categories" line', () => {
    // Root breadcrumb + empty tree: the node list is empty and nothing is being searched.
    renderTree({ breadcrumb: [], articles: [], emptySlot: <div data-testid="host-empty" /> });

    expect(screen.getByTestId('host-empty')).toBeInTheDocument();
    expect(screen.queryByText('No categories')).not.toBeInTheDocument();
  });

  it('keeps "No matches" over the empty slot while searching - that is a fact about the query', () => {
    renderTree({ breadcrumb: [], articles: [], emptySlot: <div data-testid="host-empty" /> });

    // The testid sits on Joy's Input root; the value setter lives on the inner <input>.
    fireEvent.change(screen.getByTestId('datalake-search').querySelector('input')!, {
      target: { value: 'zzz' },
    });

    expect(screen.getByText('No matches')).toBeInTheDocument();
    expect(screen.queryByTestId('host-empty')).not.toBeInTheDocument();
  });
});

describe('DataLakeChatTree uncategorized bucket', () => {
  // The lake's members with no taxonomy tag: counted by the picker directly above this tree, and
  // until now shown by no row in it (#2031). The count is the host's - the files arrive only once
  // the bucket is opened.
  const loose = { id: 'f9', fileName: 'no-tags.pdf', tags: [] } as unknown as IFabFileDocument;

  it('renders the bucket row at root with the host count, and opens it on click', () => {
    const onNavigate = vi.fn();
    renderTree({ breadcrumb: [], onNavigate, uncategorized: { files: [], count: 3 } });

    const row = screen.getByTestId('datalake-node-uncategorized');
    expect(row).toHaveTextContent('Uncategorized');
    expect(row).toHaveTextContent('3');

    fireEvent.click(row);
    expect(onNavigate).toHaveBeenCalledWith(['__uncategorized__']);
  });

  it('lists the bucket files once opened, with the same row actions as any other file', () => {
    const onViewFile = vi.fn();
    renderTree({
      breadcrumb: ['__uncategorized__'],
      articles: [],
      onViewFile,
      uncategorized: { files: [loose], count: 1 },
    });

    fireEvent.click(screen.getByTestId('datalake-file-f9'));
    expect(onViewFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'f9' }));
    expect(screen.getByTestId('datalake-row-menu-btn-f9')).toBeInTheDocument();
  });

  it('renders no bucket row when the host passes none', () => {
    renderTree({ breadcrumb: [] });

    expect(screen.queryByTestId('datalake-node-uncategorized')).toBeNull();
  });
});

describe('DataLakeChatTree draft marker', () => {
  const tree = buildTagTree([
    { tag: 'drafty', count: 1 },
    { tag: 'live', count: 2 },
    { tag: 'acme:legal', count: 1 },
  ]);

  it('marks the root folder of a draft lake and no other', () => {
    renderTree({ tree, breadcrumb: [], articles: [], draftLakePaths: new Set(['drafty']) });
    expect(screen.getByTestId('datalake-node-draft-chip-drafty')).toHaveTextContent('Draft');
    expect(screen.queryByTestId('datalake-node-draft-chip-live')).toBeNull();
  });

  it('matches a nested prefix on its full path, leaving the parent folder unmarked', () => {
    const { unmount } = renderTree({ tree, breadcrumb: [], articles: [], draftLakePaths: new Set(['acme:legal']) });
    expect(screen.queryByTestId('datalake-node-draft-chip-acme')).toBeNull();
    unmount();

    renderTree({ tree, breadcrumb: ['acme'], articles: [], draftLakePaths: new Set(['acme:legal']) });
    expect(screen.getByTestId('datalake-node-draft-chip-legal')).toBeInTheDocument();
  });
});

describe('DataLakeChatTree lake-root rows', () => {
  const node = (segment: string, fullPath: string, fileCount: number, children: TagNode[] = []): TagNode => ({
    segment,
    fullPath,
    fileCount,
    ownFileCount: 0,
    children,
  });
  const lookup = (entries: Record<string, { name: string; datalakeTag: string }>) => (path: string[]) =>
    entries[path.join(':')];

  it('labels a lake-prefix row with the lake name and still humanizes other segments', () => {
    renderTree({
      tree: [node('curation-qa-0930', 'curation-qa-0930', 4), node('some-other', 'some-other', 1)],
      breadcrumb: [],
      lakeForPath: lookup({ 'curation-qa-0930': { name: 'Curation QA 0930', datalakeTag: 'datalake:cqa' } }),
    });
    expect(screen.getByText('Curation QA 0930')).toBeTruthy();
    expect(screen.queryByText('Curation qa 0930')).toBeNull();
    expect(screen.getByText('Some other')).toBeTruthy();
  });

  it('labels the last node of a multi-segment prefix, not the namespace above it', () => {
    renderTree({
      tree: [node('acme', 'acme', 2, [node('legal', 'acme:legal', 2)])],
      breadcrumb: ['acme'],
      lakeForPath: lookup({ 'acme:legal': { name: 'Legal Vault', datalakeTag: 'datalake:legal' } }),
    });
    expect(screen.getByText('Legal Vault')).toBeTruthy();
    expect(screen.getByTestId('datalake-back').textContent).toBe('All Categories');
  });

  it('uses the lake name in the back row when popping out of the lake node', () => {
    renderTree({
      tree: [node('curation-qa-0930', 'curation-qa-0930', 4, [node('a', 'curation-qa-0930:a', 4)])],
      breadcrumb: ['curation-qa-0930', 'a'],
      lakeForPath: lookup({ 'curation-qa-0930': { name: 'Curation QA 0930', datalakeTag: 'datalake:cqa' } }),
    });
    expect(screen.getByTestId('datalake-back').textContent).toBe('Curation QA 0930');
  });

  it('shows the distinct member count, not the tag-occurrence sum, on a lake root row', () => {
    renderTree({
      tree: [node('curation-qa-0930', 'curation-qa-0930', 12)],
      breadcrumb: [],
      lakeForPath: lookup({ 'curation-qa-0930': { name: 'Curation QA 0930', datalakeTag: 'datalake:cqa' } }),
      lakeFileCounts: { 'datalake:cqa': 3 },
    });
    expect(screen.getByTestId('datalake-nodecount-curation-qa-0930').textContent).toBe('3');
  });

  it('shows a member count of 0 rather than falling back to the occurrence sum', () => {
    renderTree({
      tree: [node('curation-qa-0930', 'curation-qa-0930', 12)],
      breadcrumb: [],
      lakeForPath: lookup({ 'curation-qa-0930': { name: 'Curation QA 0930', datalakeTag: 'datalake:cqa' } }),
      lakeFileCounts: { 'datalake:cqa': 0 },
    });
    expect(screen.getByTestId('datalake-nodecount-curation-qa-0930').textContent).toBe('0');
  });

  it('filters lake-root rows by the lake name shown', () => {
    renderTree({
      tree: [node('curation-qa-0930', 'curation-qa-0930', 4), node('some-other', 'some-other', 1)],
      breadcrumb: [],
      lakeForPath: lookup({ 'curation-qa-0930': { name: 'Curation QA 0930', datalakeTag: 'datalake:cqa' } }),
    });
    fireEvent.change(screen.getByTestId('datalake-search').querySelector('input')!, {
      target: { value: 'curation qa' },
    });
    expect(screen.getByTestId('datalake-node-curation-qa-0930')).toBeTruthy();
    expect(screen.queryByTestId('datalake-node-some-other')).toBeNull();
  });

  it('falls back to the occurrence count when the lake has no member count entry', () => {
    renderTree({
      tree: [node('curation-qa-0930', 'curation-qa-0930', 12)],
      breadcrumb: [],
      lakeForPath: lookup({ 'curation-qa-0930': { name: 'Curation QA 0930', datalakeTag: 'datalake:cqa' } }),
      lakeFileCounts: {},
    });
    expect(screen.getByTestId('datalake-nodecount-curation-qa-0930').textContent).toBe('12');
  });

  it('keeps the humanized label and occurrence count on an unmapped (shared-prefix) row', () => {
    renderTree({
      tree: [node('curation-qa-0930', 'curation-qa-0930', 12)],
      breadcrumb: [],
      lakeForPath: () => undefined,
      lakeFileCounts: { 'datalake:cqa': 3, 'datalake:cqb': 5 },
    });
    expect(screen.getByTestId('datalake-node-curation-qa-0930').textContent).toContain('Curation qa 0930');
    expect(screen.getByTestId('datalake-nodecount-curation-qa-0930').textContent).toBe('12');
  });
});

describe('DataLakeChatTree containerSx', () => {
  it('lets the caller override the fixed width and display', () => {
    renderTree({ containerSx: { width: '100%', minWidth: 0, display: 'none' } });
    expect(screen.getByTestId('datalake-tree')).toHaveStyle({ width: '100%', minWidth: '0', display: 'none' });
  });

  it('keeps the fixed 260px width when no override is given', () => {
    renderTree();
    expect(screen.getByTestId('datalake-tree')).toHaveStyle({ width: '260px', display: 'flex' });
  });
});
