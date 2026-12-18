import { useCallback, useMemo, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  IconButton,
  ListItem,
  ListItemButton,
  ListItemContent,
  Skeleton,
  Tooltip,
  Typography,
} from '@mui/joy';
import SortByAlphaIcon from '@mui/icons-material/SortByAlpha';
import FolderIcon from '@mui/icons-material/Folder';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import ArticleIcon from '@mui/icons-material/Article';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import ChatIcon from '@mui/icons-material/Chat';
import RefreshIcon from '@mui/icons-material/Refresh';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import { DataLakeIcon } from '@client/app/components/datalake/dataLakeBranding';
import { buildTagTree } from '@client/app/components/Files/Browser/TagView/parseTagNamespace';
import { useGetFabFileContent } from '@client/app/hooks/data/fabFiles';
import { useDataLakeFiles, useReprocessFabFile } from '@client/app/hooks/data/dataLakes';
import MarkdownViewer from '@client/app/components/Knowledge/MarkdownViewer';
import RemoveFileFromLakeDialog from './RemoveFileFromLakeDialog';
import type { IFabFileDocument } from '@bike4mind/common';
import type { DataLakeMemberFile } from '@client/app/hooks/data/dataLakes';
import {
  countTagPaths,
  describePipelineStall,
  humanizeTagSegment,
  satisfiesTagPrefix,
  submittedTagPrefix,
  type DataLakeOrigin,
} from '@bike4mind/common';
import DataLakeTreeView, { type DataLakeTreeChrome } from '@client/app/components/datalake/DataLakeTreeView';
import { labelLakeRoot } from '@client/app/components/datalake/treeChrome';
import { isMarkdownSource, lakeChipLabel } from '@client/app/components/datalake/lakeFileText';
import MembershipArmBadge from '@client/app/components/datalake/MembershipArmBadge';

// Utilities

function cleanFileName(fileName: string): string {
  return fileName.replace(/\.[^/.]+$/, '').replace(/^\[.*?\]\s*/, '');
}

function getMeaningfulTags(file: IFabFileDocument): string[] {
  if (!file.tags) return [];
  return file.tags.map(t => t.name).filter(name => !name.startsWith('datalake:'));
}

/** Stable identity so a Set-typed prop doesn't churn every render when nothing is selected. */
const EMPTY_SELECTED_IDS: ReadonlySet<string> = new Set();

// DataLakeViewer

interface DataLakeViewerProps {
  dataLakeId: string;
  dataLakeName: string;
  tagPrefix: string;
  origin?: DataLakeOrigin;
  /**
   * Whether the caller may manage this lake (admin or creator). Gates the per-file
   * management actions (Re-process, Remove) - the lake list surfaces other users'
   * read-only public lakes. Absent -> read-only (fail-safe).
   */
  canManage?: boolean;
  onClose?: () => void;
  onAskAbout?: (prompt: string) => void;
  /** False when the host already titles the lake, as the lake page does. */
  showHeader?: boolean;
}

export default function DataLakeViewer({
  dataLakeId,
  dataLakeName,
  tagPrefix,
  origin,
  canManage,
  onClose,
  onAskAbout,
  showHeader = true,
}: DataLakeViewerProps) {
  const [breadcrumb, setBreadcrumb] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<DataLakeMemberFile | null>(null);
  const selectedFileIds = useMemo(
    () => (selectedFile ? new Set([selectedFile.id]) : EMPTY_SELECTED_IDS),
    [selectedFile]
  );

  const { data: filesResult, isLoading, isError } = useDataLakeFiles(dataLakeId);
  const articles = useMemo(() => filesResult?.data ?? [], [filesResult?.data]);

  // Build tag tree from articles, filtering to only data lake-specific tags
  const tree = useMemo(() => {
    // Same helper the wizard's request-rule mirror uses, so trimming and colon-appending cannot
    // drift between the two surfaces. `|| ':'` keeps an empty prefix matching nothing - every tag
    // startsWith(''), which would pull unrelated tags into this lake's tree.
    const prefix = submittedTagPrefix(tagPrefix) || ':';
    return buildTagTree(
      countTagPaths(
        articles.map(file =>
          (file.tags ?? [])
            .map(tag => tag.name)
            .filter(name => name.startsWith(prefix) && !name.startsWith('datalake:'))
        )
      )
    );
  }, [articles, tagPrefix]);

  const handleNavigate = useCallback((newBreadcrumb: string[]) => {
    setBreadcrumb(newBreadcrumb);
    setSelectedFile(null);
  }, []);

  const handleSelectFile = useCallback((file: DataLakeMemberFile) => {
    setSelectedFile(file);
  }, []);

  return (
    <Box
      data-testid="datalake-viewer"
      sx={{ display: 'flex', flexDirection: 'column', height: '100%', flex: 1, minWidth: 0 }}
    >
      {showHeader && (
        <Box
          data-testid="datalake-viewer-header"
          sx={{
            px: 3,
            py: 1.5,
            borderBottom: '1px solid',
            borderColor: 'divider',
            display: 'flex',
            alignItems: 'center',
            gap: 1,
          }}
        >
          <DataLakeIcon sx={{ fontSize: 20, color: 'primary.400' }} />
          <Typography level="title-md" sx={{ flex: 1 }}>
            {dataLakeName}
          </Typography>
          {onClose && (
            <Button size="sm" variant="plain" color="neutral" onClick={onClose}>
              Close
            </Button>
          )}
        </Box>
      )}

      {/* Body: sidebar + article */}
      <Box sx={{ display: 'flex', flex: 1, minHeight: 0, overflow: 'hidden' }}>
        <TreeSidebar
          tree={tree}
          articles={articles}
          tagPrefix={tagPrefix}
          lakeName={dataLakeName}
          origin={origin}
          breadcrumb={breadcrumb}
          onNavigate={handleNavigate}
          selectedFileIds={selectedFileIds}
          onSelectFile={handleSelectFile}
          isLoading={isLoading}
          isError={isError}
        />
        <ArticlePanel
          file={selectedFile}
          onAskAbout={onAskAbout}
          dataLakeId={dataLakeId}
          lakeName={dataLakeName}
          tagPrefix={tagPrefix}
          canManage={canManage}
          onRemoved={() => setSelectedFile(null)}
        />
      </Box>
    </Box>
  );
}

// Tree Sidebar

interface TreeSidebarProps {
  tree: ReturnType<typeof buildTagTree>;
  articles: DataLakeMemberFile[];
  tagPrefix: string;
  lakeName: string;
  origin?: DataLakeOrigin;
  breadcrumb: string[];
  onNavigate: (breadcrumb: string[]) => void;
  selectedFileIds: ReadonlySet<string>;
  onSelectFile: (file: DataLakeMemberFile) => void;
  isLoading: boolean;
  isError?: boolean;
}

function TreeSidebar({
  tree,
  articles,
  tagPrefix,
  lakeName,
  origin,
  breadcrumb,
  onNavigate,
  selectedFileIds,
  onSelectFile,
  isLoading,
  isError,
}: TreeSidebarProps) {
  // Files in the lake with no prefix-matching (non-meta) tag - surfaced under "Uncategorized".
  // Shares the server's predicate so this bucket holds exactly the files the write doors and the
  // backfill consider uncategorized; a local copy already drifted on the bare-prefix case.
  const prefixNorm = submittedTagPrefix(tagPrefix) || ':';
  const label = labelLakeRoot({ name: lakeName, fileTagPrefix: prefixNorm, origin }, humanizeTagSegment);
  const uncategorizedFiles = useMemo(
    () =>
      [...articles]
        .filter(
          f =>
            !satisfiesTagPrefix(
              (f.tags ?? []).map(t => t.name),
              prefixNorm
            )
        )
        .sort((a, b) => a.fileName.localeCompare(b.fileName)),
    [articles, prefixNorm]
  );

  const chrome: DataLakeTreeChrome = {
    containerSx: {
      width: 280,
      minWidth: 280,
      borderRight: '1px solid',
      borderColor: 'divider',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
    },
    toolbarSx: { p: 1.5, pb: 1, display: 'flex', gap: 0.5, alignItems: 'center' },
    searchPlaceholder: 'Filter...',
    searchSx: { fontSize: '13px', flex: 1 },
    renderSortButton: (sortBy, toggle) => (
      <Tooltip title={sortBy === 'count' ? 'Sort: by count (click for A-Z)' : 'Sort: A-Z (click for count)'} size="sm">
        <IconButton
          size="sm"
          variant={sortBy === 'alpha' ? 'soft' : 'plain'}
          color="neutral"
          onClick={toggle}
          data-testid="datalake-sort-toggle"
          data-sort={sortBy}
          sx={{ flexShrink: 0 }}
        >
          <SortByAlphaIcon sx={{ fontSize: 18 }} />
        </IconButton>
      </Tooltip>
    ),
    renderBackRow: (label, onBack) => (
      <ListItemButton onClick={onBack} sx={{ px: 1.5, py: 0.75, gap: 1, minHeight: 36 }} data-testid="datalake-back">
        <ArrowBackIcon sx={{ fontSize: 16, color: 'text.tertiary' }} />
        <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
          {label}
        </Typography>
      </ListItemButton>
    ),
    backRowPlacement: 'above',
    scrollSx: { flex: 1, overflow: 'auto' },
    nodeListSx: { '--ListItem-paddingX': '12px', '--ListItem-paddingY': '4px' },
    fileListSx: { '--ListItem-paddingX': '12px', '--ListItem-paddingY': '6px' },
    renderNodeRow: (node, depth, onOpen) => (
      <ListItem>
        <ListItemButton
          onClick={onOpen}
          sx={{ borderRadius: 'sm', gap: 1 }}
          data-testid={`datalake-node-${node.segment}`}
        >
          {node.children.length > 0 ? (
            <FolderIcon sx={{ fontSize: 18, color: 'warning.400' }} />
          ) : (
            <FolderOpenIcon sx={{ fontSize: 18, color: 'warning.300' }} />
          )}
          <ListItemContent>
            <Typography level="body-sm" sx={{ fontWeight: 'md' }}>
              {label(node.segment, depth)}
            </Typography>
          </ListItemContent>
          <Chip size="sm" variant="soft" color="neutral" sx={{ minHeight: 20, fontSize: '11px' }}>
            {node.fileCount}
          </Chip>
        </ListItemButton>
      </ListItem>
    ),
    renderFileRow: (file, selected, onSelect) => (
      <ListItem>
        <ListItemButton
          selected={selected}
          onClick={onSelect}
          sx={{ borderRadius: 'sm', gap: 1 }}
          data-testid={`datalake-file-${file.id}`}
        >
          <ArticleIcon sx={{ fontSize: 16, color: 'text.tertiary', flexShrink: 0 }} />
          <ListItemContent>
            <Typography level="body-xs" noWrap sx={{ fontWeight: selected ? 'lg' : undefined }}>
              {file.fileName.replace(/\.[^/.]+$/, '')}
            </Typography>
          </ListItemContent>
        </ListItemButton>
      </ListItem>
    ),
    humanize: label,
    allCategoriesLabel: 'All Categories',
    emptyFilesLabel: 'No files found',
    errorLabel: 'Failed to load files',
  };

  return (
    <DataLakeTreeView
      tree={tree}
      articles={articles}
      breadcrumb={breadcrumb}
      onNavigate={onNavigate}
      selectedFileIds={selectedFileIds}
      onSelectFile={onSelectFile}
      isLoading={isLoading}
      isError={isError}
      chrome={chrome}
      uncategorized={{
        files: uncategorizedFiles,
        renderRow: (count, onOpen) => (
          <ListItem>
            <ListItemButton
              onClick={onOpen}
              sx={{ borderRadius: 'sm', gap: 1 }}
              data-testid="datalake-node-uncategorized"
            >
              <FolderOpenIcon sx={{ fontSize: 18, color: 'neutral.400' }} />
              <ListItemContent>
                <Typography level="body-sm" sx={{ fontWeight: 'md', fontStyle: 'italic', color: 'text.secondary' }}>
                  Uncategorized
                </Typography>
              </ListItemContent>
              <Chip size="sm" variant="soft" color="neutral" sx={{ minHeight: 20, fontSize: '11px' }}>
                {count}
              </Chip>
            </ListItemButton>
          </ListItem>
        ),
      }}
    />
  );
}

// Article Panel

function ArticlePanel({
  file,
  onAskAbout,
  dataLakeId,
  lakeName,
  tagPrefix,
  canManage,
  onRemoved,
}: {
  file: DataLakeMemberFile | null;
  onAskAbout?: (prompt: string) => void;
  dataLakeId: string;
  lakeName: string;
  tagPrefix: string;
  canManage?: boolean;
  onRemoved?: () => void;
}) {
  const { data: content, isLoading } = useGetFabFileContent(file);
  const reprocess = useReprocessFabFile(dataLakeId);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const stallNotice = file ? describePipelineStall(file) : null;

  if (!file) {
    return (
      <Box
        data-testid="datalake-article-empty"
        sx={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 2,
          p: 4,
          color: 'text.tertiary',
        }}
      >
        <DataLakeIcon sx={{ fontSize: 48, opacity: 0.4 }} />
        <Typography level="title-lg" sx={{ color: 'text.secondary' }}>
          Select a file
        </Typography>
        <Typography level="body-sm" sx={{ maxWidth: 360, textAlign: 'center' }}>
          Choose a file from the sidebar to view its content.
        </Typography>
      </Box>
    );
  }

  const title = cleanFileName(file.fileName);
  const tags = getMeaningfulTags(file);

  return (
    <Box
      data-testid="datalake-article"
      sx={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minWidth: 0 }}
    >
      <Box sx={{ px: 3, pt: 2.5, pb: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1, mb: 1 }}>
          <Typography level="h4" sx={{ flex: 1, minWidth: 0 }}>
            {title}
          </Typography>
          {/* Re-process and Remove mutate lake content, so they are owner-or-admin only
              (the backend enforces the same). Hidden when viewing a read-only lake.
              No canRebuild split here, unlike the standalone DataLakeArticlePanel: this pane's one
              render site (DataLakeDiscoverPanel) hardcodes canManage to false for a read-only
              preview, so there is no caller for the wider gate to admit. If this ever gains a
              managing caller, port that split rather than reinventing it. */}
          {canManage && (
            <>
              <Tooltip title="Re-run chunking + vectorization" size="sm">
                <Button
                  size="sm"
                  variant="outlined"
                  color="neutral"
                  data-testid={`datalake-reprocess-btn-${file.id}`}
                  startDecorator={<RefreshIcon sx={{ fontSize: 16 }} />}
                  loading={reprocess.isPending}
                  onClick={() => reprocess.mutate(file.id)}
                  sx={{ flexShrink: 0, fontSize: '13px' }}
                >
                  Re-process
                </Button>
              </Tooltip>
              <Tooltip title="Remove this file from the data lake" size="sm">
                <Button
                  size="sm"
                  variant="outlined"
                  color="danger"
                  data-testid={`datalake-removefile-btn-${file.id}`}
                  startDecorator={<DeleteOutlineIcon sx={{ fontSize: 16 }} />}
                  onClick={() => setConfirmRemove(true)}
                  sx={{ flexShrink: 0, fontSize: '13px' }}
                >
                  Remove
                </Button>
              </Tooltip>
            </>
          )}
        </Box>
        {/* Pipeline state (no extractable text, a halted rebuild) is derived from its own fields;
            `notes` is the owner's own text and is shown alongside, not in place of it. */}
        {stallNotice && (
          <Typography level="body-xs" sx={{ color: 'warning.500', mb: 1 }}>
            {'\u26a0\ufe0f'} {stallNotice}
          </Typography>
        )}
        {file.notes && (
          <Typography level="body-xs" sx={{ color: 'text.secondary', mb: 1 }}>
            {file.notes}
          </Typography>
        )}
        {(tags.length > 0 || file.membershipArm) && (
          <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
            <MembershipArmBadge arm={file.membershipArm} />
            {tags.map(tag => (
              <Chip key={tag} size="sm" variant="soft" color="neutral" sx={{ fontSize: '11px' }}>
                {lakeChipLabel(tag, { name: lakeName, fileTagPrefix: tagPrefix })}
              </Chip>
            ))}
          </Box>
        )}
      </Box>

      <Box sx={{ flex: 1, overflow: 'auto', px: 3, py: 2 }}>
        {isLoading ? (
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            <Skeleton variant="text" level="h4" sx={{ width: '60%' }} />
            <Skeleton variant="text" level="body-md" sx={{ width: '100%' }} />
            <Skeleton variant="text" level="body-md" sx={{ width: '90%' }} />
            <Skeleton variant="text" level="body-md" sx={{ width: '70%' }} />
          </Box>
        ) : content ? (
          <MarkdownViewer content={content} stripFrontmatter preserveLineBreaks={!isMarkdownSource(file)} />
        ) : (
          <Typography level="body-sm" sx={{ color: 'text.tertiary' }}>
            Unable to load file content.
          </Typography>
        )}
      </Box>

      {onAskAbout && (
        <Box sx={{ px: 3, py: 1.5, borderTop: '1px solid', borderColor: 'divider' }}>
          <Button
            size="sm"
            variant="soft"
            color="primary"
            startDecorator={<ChatIcon sx={{ fontSize: 16 }} />}
            onClick={() => onAskAbout(`Tell me about: ${title}`)}
            sx={{ fontSize: '13px' }}
          >
            Ask about this file
          </Button>
        </Box>
      )}

      <RemoveFileFromLakeDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        file={file}
        lakeName={lakeName}
        dataLakeId={dataLakeId}
        onRemoved={onRemoved}
      />
    </Box>
  );
}
