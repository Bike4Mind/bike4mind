import { useCallback, type ReactNode } from 'react';
import {
  Box,
  Button,
  Chip,
  IconButton,
  ListItem,
  ListItemButton,
  ListItemContent,
  Tooltip,
  Typography,
  useTheme,
} from '@mui/joy';
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined';
import ArticleOutlinedIcon from '@mui/icons-material/ArticleOutlined';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import AttachFileIcon from '@mui/icons-material/AttachFile';
import CloseIcon from '@mui/icons-material/Close';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import HelpOutlineIcon from '@mui/icons-material/HelpOutline';
import VisibilityOutlinedIcon from '@mui/icons-material/VisibilityOutlined';
import { HEADER_ICON_BUTTON_SX } from '@client/app/components/Session/AISettings/headerIconButtonSx';
import type { TagNode } from '@client/app/components/Files/Browser/TagView/parseTagNamespace';
import type { SxProps } from '@mui/joy/styles/types';
import FileIndexingAlert from './FileIndexingAlert';
import DataLakeTreeView, { type DataLakeTreeChrome, type DataLakeUncategorized } from './DataLakeTreeView';
import TreeRowLabel from './TreeRowLabel';
import LakeDraftChip from './LakeDraftChip';
import { RowActionsMenu, RowMenuItem } from './rowActionsMenu';
import { inkFor } from '@client/app/components/datalake/deckChrome';
import {
  COUNT_CHIP_SX,
  FOOTER_BTN_SX,
  ICON_BTN_SX,
  SORT_MODE_ICON,
  TREE_BACK_STICKY_SX,
  TREE_LIST_SX,
  TREE_SCROLL_SX,
  hueForBranch,
  humanizeSegment,
  treeBackRowSx,
  treeRowSx,
} from '@client/app/components/datalake/treeChrome';
import type { IFabFileDocument } from '@bike4mind/common';
import type { DataLakeBrowseSource } from '@client/app/hooks/data/dataLakes';
import { gray } from '@client/app/utils/themes/colors';

interface DataLakeChatTreeProps {
  tree: TagNode[];
  /** All data-lake articles, used to filter at leaf nodes without additional API calls. */
  articles: IFabFileDocument[];
  breadcrumb: string[];
  onNavigate: (breadcrumb: string[]) => void;
  /** Threaded to DataLakeTreeView's cross-tree article search. */
  source?: DataLakeBrowseSource;
  /**
   * A lake's Uncategorized bucket: its members carrying no tag under the lake's own prefix, which
   * the tag tree has no branch for. `depth` pins it inside that lake's folder when several lakes share the tree.
   * `count` comes from the same tag-counts payload as the picker's number; `files` is fetched only
   * once the bucket is opened and is empty until then.
   */
  uncategorized?: Omit<DataLakeUncategorized, 'renderRow'>;
  selectedFileIds: ReadonlySet<string>;
  /**
   * Tag paths (`acme:legal`, no trailing colon) of the draft lakes in view. A folder whose FULL path
   * is one of these is that lake's root and gets the draft marker; matching on the path rather than
   * the segment keeps a nested prefix's parent folder unmarked.
   */
  draftLakePaths?: ReadonlySet<string>;
  /** Menu action: attach the file to the chat session. */
  onAttachFile: (file: IFabFileDocument) => void;
  /** Open the file. Runs from the row's own click as well as the menu's View item. */
  onViewFile: (file: IFabFileDocument) => void;
  /** Gates the menu's Remove item (owning lake resolved + manageable). */
  canDeleteFile: (file: IFabFileDocument) => boolean;
  /** Menu action: request removal from the owning lake (host owns the confirm). */
  onDeleteFile: (file: IFabFileDocument) => void;
  isLoading: boolean;
  isError?: boolean;
  /** Header title (the lake root label, e.g. "Data Lakes"). */
  title?: string;
  /** Gear button - opens the Manage Lakes panel (same as the legacy Manage Lakes button). */
  onManage?: () => void;
  /** Blue + button - opens the Create Lake wizard. */
  onCreateLake?: () => void;
  /** Header close (X) button - turns Data Lake mode off for this chat. */
  onClose?: () => void;
  /** Rendered between the header bar and the search toolbar: the lake picker and, once a lake
   *  is scoped, its actions strip (see DataLakeLakePicker / SelectedLakeHeader). */
  subHeader?: ReactNode;
  /** Replaces the plain "No categories" line when the host knows why the tree is empty. */
  emptySlot?: ReactNode;
  /**
   * Resting hint above the footer buttons advertising drag-to-ingest. The drop overlay only
   * appears once a drag is already underway, so without this the ingest capability is invisible
   * at rest - the one thing the retired page's header row carried that has no other home.
   */
  dropHint?: string;
  /** Resolves a node's full path to the lake whose tag prefix it is, so the row shows the lake's
   *  own name. Must return undefined for a prefix more than one lake holds. */
  lakeForPath?: (path: string[]) => { name: string; datalakeTag: string } | undefined;
  /** Distinct members per `datalakeTag`; a lake-root row shows this instead of `node.fileCount`,
   *  which sees only taxonomy-tagged files and, in a single-lake scope (where the rows above each
   *  lake are scoped away), sums its children. Meta-tag-only members sit under Uncategorized. */
  lakeFileCounts?: Record<string, number>;
  /** Overrides on the card's container, applied last (the phone layout drops the fixed width). */
  containerSx?: SxProps;
}

/**
 * Chat-embedded Data Lake tree: a rounded sidenav-style card with its own header (title + info +
 * close), sub-header (lake picker + scoped-lake actions) and footer (Manage / Create), used as the
 * left rail beside a chat in Data Lake mode. The only Data Lake browse surface there is (#1943).
 */
export default function DataLakeChatTree({
  tree,
  articles,
  breadcrumb,
  onNavigate,
  source,
  uncategorized,
  selectedFileIds,
  draftLakePaths,
  onAttachFile,
  onViewFile,
  canDeleteFile,
  onDeleteFile,
  isLoading,
  isError,
  title,
  onManage,
  onCreateLake,
  onClose,
  subHeader,
  emptySlot,
  dropHint,
  lakeForPath,
  lakeFileCounts,
  containerSx,
}: DataLakeChatTreeProps) {
  const theme = useTheme();
  const isDark = theme.palette.mode === 'dark';

  const headerBar = (
    <Box
      className="datalake-tree-header"
      sx={{
        height: '48px',
        boxSizing: 'border-box',
        p: '12px',
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        borderBottom: '1px solid',
        borderColor: isDark ? gray[800] : gray[200],
      }}
    >
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: '2px' }}>
        <Typography noWrap sx={{ fontSize: '14px', fontWeight: 300, color: 'text.primary' }}>
          {title}
        </Typography>
        <Tooltip
          title="Ground this chat in your Data Lakes - the assistant answers from the files in your lakes, with citations. Turn it on for any chat; use Create to add a lake and Manage to organize them."
          placement="top"
          size="sm"
          sx={{ maxWidth: 280 }}
        >
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="About Data Lakes"
            data-testid="datalake-info-icon"
            sx={{ ...HEADER_ICON_BUTTON_SX, flexShrink: 0 }}
          >
            <HelpOutlineIcon sx={{ fontSize: 16 }} />
          </IconButton>
        </Tooltip>
      </Box>
      {onClose && (
        <Tooltip title="Close Data Lakes" size="sm">
          <IconButton
            variant="plain"
            color="neutral"
            onClick={onClose}
            aria-label="Close Data Lakes"
            data-testid="datalake-close-btn"
            sx={theme => ({
              ...ICON_BTN_SX,
              // No pressed/active fill - the icon brightening is the only affordance.
              '--variant-plainActiveBg': 'transparent',
              // Icon reads this var; the button flips it on hover so the swap can't lose a
              // specificity fight with the icon's own color. text.icon == text.tertiary in
              // this theme, so hover uses the brighter neutral plain color instead.
              '--dl-close-color': theme.vars.palette.text.tertiary,
              '&:hover': { '--dl-close-color': theme.vars.palette.neutral.plainColor },
            })}
          >
            <CloseIcon sx={{ fontSize: 18, color: 'var(--dl-close-color)', transition: 'color 0.15s' }} />
          </IconButton>
        </Tooltip>
      )}
    </Box>
  );

  const header = (
    <>
      {headerBar}
      {subHeader}
    </>
  );

  const footer = (onManage || onCreateLake || dropHint) && (
    // Sticky bottom bar: drop hint, then manage / create lakes. Pinned below the scrollable list
    // by being TreeView's footer slot, outside the scroll pane.
    <Box
      className="datalake-tree-footer"
      sx={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: '8px',
        p: '12px',
        borderTop: '1px solid',
        borderColor: isDark ? gray[800] : gray[200],
      }}
    >
      {dropHint && (
        <Box
          data-testid="datalake-drop-hint"
          sx={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 0.5,
            px: 1,
            minHeight: 32,
            borderRadius: 'sm',
            border: '1px dashed',
            borderColor: isDark ? gray[800] : gray[200],
            color: 'text.tertiary',
          }}
        >
          <CloudUploadIcon sx={{ fontSize: 15 }} />
          <Typography level="body-xs" sx={{ color: 'inherit', whiteSpace: 'nowrap' }}>
            {dropHint}
          </Typography>
        </Box>
      )}
      {onManage && (
        <Button
          variant="outlined"
          color="neutral"
          onClick={onManage}
          data-testid="datalake-manage-btn"
          sx={FOOTER_BTN_SX}
        >
          Manage
        </Button>
      )}
      {onCreateLake && (
        <Button
          variant="solid"
          color="primary"
          onClick={onCreateLake}
          data-testid="datalake-create-btn"
          sx={FOOTER_BTN_SX}
        >
          Create
        </Button>
      )}
    </Box>
  );

  // A lake-root row shows the lake's name and distinct member count; TreeView reads the same
  // values for search and sort.
  const lakeRootDisplay = useCallback(
    (node: TagNode, depth: number) => {
      const lake = lakeForPath?.([...breadcrumb.slice(0, depth), node.segment]);
      return lake && { label: lake.name, count: lakeFileCounts?.[lake.datalakeTag] ?? node.fileCount };
    },
    [lakeForPath, lakeFileCounts, breadcrumb]
  );

  const chrome: DataLakeTreeChrome = {
    containerSx: [
      {
        width: 260,
        minWidth: 260,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        // Styled to match the main app sidenav (see layouts/Notebook/Sidenav/index.tsx).
        backgroundColor: 'background.surface2',
        border: '1px solid',
        borderColor: isDark ? gray[800] : gray[200],
        borderRadius: '10px',
      },
      ...(Array.isArray(containerSx) ? containerSx : [containerSx ?? false]),
    ],
    toolbarSx: { mt: '12px', mb: '20px', px: '12px', display: 'flex', gap: '10px', alignItems: 'center' },
    searchPlaceholder: 'Search',
    searchSx: { flex: 1, '--Input-minHeight': '32px', color: 'text.primary', boxShadow: 'none' },
    renderSortButton: (sortBy, toggle) => {
      const SortModeIcon = SORT_MODE_ICON[sortBy];
      return (
        <Tooltip
          title={sortBy === 'count' ? 'Sort: by count (click for A-Z)' : 'Sort: A-Z (click for count)'}
          size="sm"
        >
          <IconButton
            variant="outlined"
            color="neutral"
            onClick={toggle}
            data-testid="datalake-sort-toggle"
            data-sort={sortBy}
            sx={{ ...ICON_BTN_SX, flexShrink: 0 }}
          >
            <SortModeIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </Tooltip>
      );
    },
    renderBackRow: (label, onBack) => (
      <ListItemButton
        onClick={onBack}
        data-testid="datalake-back"
        sx={treeBackRowSx(theme.palette.notebooklist.hoverBg)}
      >
        <ArrowBackIcon sx={{ fontSize: 16, color: 'text.secondary', flexShrink: 0 }} />
        <Typography noWrap sx={{ fontSize: '14px', fontWeight: 400, color: 'text.primary' }}>
          {label}
        </Typography>
      </ListItemButton>
    ),
    backRowPlacement: 'sticky',
    stickyBackSx: TREE_BACK_STICKY_SX,
    scrollSx: { ...TREE_SCROLL_SX, px: '8px' },
    nodeListSx: TREE_LIST_SX,
    fileListSx: TREE_LIST_SX,
    renderNodeRow: (node, depth, onOpen) => {
      const branchInk = inkFor(hueForBranch(node.segment, breadcrumb), isDark);
      const shown = lakeRootDisplay(node, depth);
      return (
        <ListItem>
          <ListItemButton
            onClick={onOpen}
            sx={treeRowSx(theme.palette.notebooklist.hoverBg)}
            data-testid={`datalake-node-${node.segment}`}
          >
            <FolderOutlinedIcon sx={{ fontSize: 16, color: branchInk, flexShrink: 0 }} />
            <ListItemContent>
              <TreeRowLabel label={shown?.label ?? humanizeSegment(node.segment, depth)} />
            </ListItemContent>
            {draftLakePaths?.has([...breadcrumb, node.segment].join(':')) && (
              <LakeDraftChip testId={`datalake-node-draft-chip-${node.segment}`} />
            )}
            <Chip
              size="sm"
              variant="soft"
              color="neutral"
              sx={COUNT_CHIP_SX}
              data-testid={`datalake-nodecount-${node.segment}`}
            >
              {shown?.count ?? node.fileCount}
            </Chip>
          </ListItemButton>
        </ListItem>
      );
    },
    renderFileRow: (file, selected) => (
      <ListItem>
        {/* Clicking the row runs the View action - the same ListItemButton the folder rows use,
            so the two lists share their geometry and hover treatment. The actions trigger
            reveals on hover/focus, stays visible on touch (no-hover) devices, and pins while its
            menu is open (:has on aria-expanded) so the anchor cannot fade under an open menu. */}
        <ListItemButton
          // Deliberately NOT Joy's `selected`: that paints its own active-variant ground, which
          // overrides the sidebar-matching background below. aria-current carries the state.
          aria-current={selected ? 'true' : undefined}
          onClick={() => onViewFile(file)}
          data-testid={`datalake-file-${file.id}`}
          sx={{
            ...treeRowSx(theme.palette.notebooklist.hoverBg),
            // Tighter than the folder rows' 8px so the actions trigger sits closer to the edge.
            paddingInlineEnd: '4px',
            // Selected state mirrors the sidebar's active chat row (Session/SidenavItem): the
            // focused ground plus a 2px primary bar at the left edge, hover leaves it alone, and
            // the row's actions stay revealed. Keep the two in sync if either changes.
            position: 'relative',
            backgroundColor: selected ? theme.palette.notebooklist.focusedBackground : undefined,
            '&::before': selected
              ? {
                  content: '""',
                  position: 'absolute',
                  left: 0,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  width: '2px',
                  height: '80%',
                  backgroundColor: theme.palette.primary[500],
                  borderRadius: '1px',
                }
              : undefined,
            '&:hover': selected ? { backgroundColor: theme.palette.notebooklist.focusedBackground } : undefined,
            '@media (hover: hover)': { '& .dl-row-actions': { opacity: selected ? 1 : 0 } },
            '&:hover .dl-row-actions, &:focus-within .dl-row-actions': { opacity: 1 },
            '&:has([aria-expanded="true"]) .dl-row-actions': { opacity: 1 },
          }}
        >
          {/* Icon and label stay constant across selection, as in the sidebar - the ground and
              the left bar carry the state on their own. A processing failure overrides both to
              danger so an unfindable file reads as failed at a glance. */}
          <ArticleOutlinedIcon
            sx={{ fontSize: 16, color: file.error && !file.vectorized ? 'danger.500' : 'text.tertiary', flexShrink: 0 }}
          />
          <ListItemContent>
            <TreeRowLabel
              label={file.fileName.replace(/\.[^/.]+$/, '')}
              color={file.error && !file.vectorized ? 'danger.500' : undefined}
            />
          </ListItemContent>
          <FileIndexingAlert file={file} />
          {/* The row itself is the View action, so an actions click must not also fire it.
              Caught here rather than on the trigger: MenuButton owns its own onClick. */}
          <Box
            className="dl-row-actions"
            onClick={e => e.stopPropagation()}
            sx={{ display: 'flex', alignItems: 'center', gap: '2px', flexShrink: 0, transition: 'opacity 0.15s' }}
          >
            <RowActionsMenu testId={`datalake-row-menu-btn-${file.id}`} ariaLabel="File actions">
              <RowMenuItem
                testId={`datalake-attach-item-${file.id}`}
                icon={<AttachFileIcon sx={{ fontSize: 16 }} />}
                label="Attach to chat"
                onClick={() => onAttachFile(file)}
              />
              <RowMenuItem
                testId={`datalake-view-item-${file.id}`}
                icon={<VisibilityOutlinedIcon sx={{ fontSize: 16 }} />}
                label="View"
                onClick={() => onViewFile(file)}
              />
              {canDeleteFile(file) && (
                <RowMenuItem
                  testId={`datalake-delete-item-${file.id}`}
                  icon={<DeleteOutlineIcon sx={{ fontSize: 16 }} />}
                  label="Remove"
                  onClick={() => onDeleteFile(file)}
                  danger
                />
              )}
            </RowActionsMenu>
          </Box>
        </ListItemButton>
      </ListItem>
    ),
    humanize: (segment, depth) =>
      lakeForPath?.([...breadcrumb.slice(0, depth), segment])?.name ?? humanizeSegment(segment, depth),
    allCategoriesLabel: 'All Categories',
    emptyFilesLabel: 'No articles found',
    errorLabel: 'Failed to load articles',
  };

  return (
    // The chrome's file rows wire their own onClick straight to onViewFile, so TreeView's
    // per-row callback is unused here (the manager nav and Viewer use it) and gets a no-op.
    <DataLakeTreeView
      tree={tree}
      articles={articles}
      breadcrumb={breadcrumb}
      onNavigate={onNavigate}
      source={source}
      selectedFileIds={selectedFileIds}
      onSelectFile={() => {}}
      uncategorized={
        uncategorized && {
          ...uncategorized,
          // Italic + neutral folder, matching the manager nav's row: the bucket is not a category
          // anyone named, so it must not read as one of the taxonomy branches above it.
          renderRow: (count, onOpen) => (
            <ListItem>
              <ListItemButton
                onClick={onOpen}
                data-testid="datalake-node-uncategorized"
                sx={treeRowSx(theme.palette.notebooklist.hoverBg)}
              >
                <FolderOutlinedIcon sx={{ fontSize: 16, color: 'neutral.400', flexShrink: 0 }} />
                <ListItemContent>
                  {/* Not TreeRowLabel: a fixed one-word label never clips, so its measuring
                      tooltip would be dead weight - and it carries no italic. */}
                  <Typography
                    noWrap
                    sx={{ fontSize: '14px', fontWeight: 400, fontStyle: 'italic', color: 'text.secondary' }}
                  >
                    Uncategorized
                  </Typography>
                </ListItemContent>
                <Chip size="sm" variant="soft" color="neutral" sx={COUNT_CHIP_SX}>
                  {count}
                </Chip>
              </ListItemButton>
            </ListItem>
          ),
        }
      }
      isLoading={isLoading}
      isError={isError}
      chrome={chrome}
      nodeDisplay={lakeRootDisplay}
      header={header}
      footer={footer}
      emptySlot={emptySlot}
    />
  );
}
