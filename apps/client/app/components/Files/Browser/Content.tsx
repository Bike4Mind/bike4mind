import {
  DEFAULT_STORAGE_LIMIT_MB,
  IFabFileDocument,
  InviteType,
  isFabFileTypeFilter,
  isMediaOnlyMimeType,
  KnowledgeType,
  storageLimitToBytes,
} from '@bike4mind/common';
import { useSessions, useWorkBenchFiles, useWorkBenchStore } from '@client/app/contexts/SessionsContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useLLM } from '@client/app/contexts/LLMContext';
import {
  ISearchFabFilesParams,
  useBulkDeleteFiles,
  useCreateFabFile,
  usePaginatedSearchFabFiles,
  useSearchFabFiles,
} from '@client/app/hooks/data/fabFiles';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { useUpdateSession } from '@client/app/hooks/data/sessions';
import { formatSessionTitle } from '@client/app/utils/sessionTitle';
import { useGetFileTags, useToggleTagToFiles, useCreateFileTag } from '@client/app/hooks/data/tag';
import { useAddFilesToLake, useGetDataLakes } from '@client/app/hooks/data/dataLakes';
import { useConfirmation } from '@client/app/hooks/useConfirmation';
import { MobileTopBar } from '@client/app/components/MobileTopBar';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import LocalOfferIcon from '@mui/icons-material/LocalOffer';
import { Box, Button, Chip, Typography, Modal, ModalDialog, ModalClose, Stack } from '@mui/joy';
import { FieldTooltip } from '@client/app/components/help';
import { FC, useState, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import FileStorageBar from '../../common/FileStorageBar';
import StorageBreakdown from '../../common/StorageBreakdown';
import ShareDocumentModal from '../../common/ShareModal';
import CreateKnowledgeFromUrl from '../../Knowledge/CreateKnowledgeFromUrl';
import { useKnowledgeModal } from '../../Knowledge/KnowledgeModal';
import TagForm from '../../Tag/Form';
import { useFileBrowserInstance } from './instanceContext';
import { isCoreTutorialWalkActive } from '../../tutorial/core/walkActive';
import FileBrowserActions from './Actions';
import FileBrowserFilter from './Filter';
import { withGeneratedFilter } from './GeneratedFilterToggle';
import { hasLockedFilters, hasUserFilters, isFilterLocked, toSearchFilters, withLockedFilters } from './browserFilters';
import LibraryFilterBar from './LibraryFilterBar';
import FileBrowserList, { type FileBrowserListProps } from './List';
import ResearchEngineModal from '../../ResarchEngine/Modal';
import FileBrowserViewActions, { ViewMode } from './ViewActions';
import TagSidebar from './TagSidebar';
import { TagViewPanel } from './TagView';
import { HomeViewPanel } from './HomeView';
import { MobileSearchFilter } from './MobileSearchFilter';
import { UploadActionsSelect } from './UploadActionsSelect';
import GenerateAudioButton from '../GenerateAudio/GenerateAudioButton';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { useAdminSettingsCache } from '@client/app/hooks/useAdminSettingsCache';
import { useFeatureEnabled } from '@client/app/hooks/useFeatureEnabled';
import { useWebsocket } from '@client/app/contexts/WebsocketContext';
import { useQueryClient } from '@tanstack/react-query';

// Pagination constants
const FILES_PER_PAGE = 20;

// Desktop toolbar widths (px) at which its rows merge. The widest translated Research label (ru) is 34px
// wider than the English one, putting tabs + actions at ~804 and tabs + filters + actions at ~1294, so each
// switch sits above that with roughly 35px and 25px of headroom. Re-measure if the view tabs (fixed at 360px
// in ViewActions.tsx) or the action labels change: a label that outgrows the headroom spills across the row
// instead of wrapping.
const TOOLBAR_TWO_ROW_MIN_WIDTH_PX = 840;
const TOOLBAR_SINGLE_ROW_MIN_WIDTH_PX = 1320;

const FileBrowserContent = () => {
  const { t } = useTranslation();
  const { currentUser } = useUser();
  const confirm = useConfirmation();
  const { selectedIds, setSelectedIds, setOpen, fileToShare, setFileToShare, config, closable } =
    useFileBrowserInstance();
  const [showBulkShareModal, setShowBulkShareModal] = useState(false);
  const model = useLLM(state => state.model);
  const { data: modelInfo } = useModelInfo();
  const { isFeatureEnabled } = useFeatureEnabled();
  const isResearchEngineFeatureEnabled = isFeatureEnabled('enableResearchEngine');

  const openDataLakeManager = useDataLakeWizardStore(s => s.openManager);
  // Admin flag (useAdminSettingsCache), distinct from the experimental-features
  // isFeatureEnabled above: hide the Data Lakes manager entry when the feature is
  // off, matching the rest of the data-lake surface (CreateDataLakeButton etc).
  const { isFeatureEnabled: isAdminFeatureEnabled } = useAdminSettingsCache();

  // WebSocket subscription for real-time file vectorization updates
  const { subscribeToAction } = useWebsocket();
  const queryClient = useQueryClient();

  // Tag sidebar state
  const [isTagSidebarOpen, setIsTagSidebarOpen] = useState(false);

  // Tag creation modal state
  const [showTagModal, setShowTagModal] = useState(false);

  const { mutateAsync: createTag, isPending: isPendingCreateTag } = useCreateFileTag();

  const { currentSessionId, currentSession } = useSessions();
  const workBenchFiles = useWorkBenchFiles(currentSessionId);
  const updateSession = useUpdateSession();
  const [filter, setFilter] = useState<ISearchFabFilesParams>(() =>
    config.initialFilters ? { filters: toSearchFilters(config.initialFilters) } : {}
  );
  const { lockedFilters } = config;
  const isTypeLocked = isFilterLocked(lockedFilters, 'type');
  const isSourceLocked = isFilterLocked(lockedFilters, 'source');
  const showLibraryFilters = Boolean(lockedFilters || config.enableStar || config.enableModelFilter);

  const [tagViewInitialNamespace, setTagViewInitialNamespace] = useState<string | undefined>();
  const [navigatedFromTags, setNavigatedFromTags] = useState(false);

  const [viewAction, setViewActions] = useState<{
    viewMode?: ViewMode;
    order?: ISearchFabFilesParams['order'];
  }>({
    order: {
      by: 'fileName',
      direction: 'asc',
    },
    viewMode: config.initialViewMode ?? 'home',
  });
  const [sortField, setSortField] = useState<'fileName' | 'fileSize' | 'createdAt'>('createdAt');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  // Upload functionality
  const createFile = useCreateFabFile();
  const [openUrlModal, setOpenUrlModal] = useState(false);
  const [setKnowledgeOpen, setSelectedFabFileId, setViewOnly] = useKnowledgeModal(
    useShallow(state => [state.setOpen, state.setSelectedFabFileId, state.setViewOnly] as const)
  );

  const [currentPage, setCurrentPage] = useState(1);

  const {
    data,
    isLoading: isLoadingAllFiles,
    isPlaceholderData,
  } = usePaginatedSearchFabFiles({
    // The box keeps what was typed; the query (and its cache key) gets the trimmed term.
    ...withLockedFilters({ ...filter, search: filter.search?.trim() || undefined }, lockedFilters),
    order: { by: sortField, direction: sortDirection },
    page: currentPage,
  });

  // Overview tab renders its own "Recent" list (separate from the paginated allFiles
  // list below), so it's only fetched while that tab is active.
  const { data: recentData, isLoading: isLoadingRecent } = useSearchFabFiles(
    withLockedFilters(
      { order: { by: 'createdAt', direction: 'desc' }, pagination: { page: 1, limit: 8 } },
      lockedFilters
    ),
    { enabled: viewAction.viewMode === 'home' }
  );
  const recentFiles = recentData?.data?.slice(0, 8) || [];

  const { mutateAsync: toggleTagToFiles } = useToggleTagToFiles();
  const { data: fileTags } = useGetFileTags();
  // "Add to lake" targets are narrowed to `l.canManage` AND what the write door itself will
  // accept. `l.canManage` also passes on the org-admin/org-grant rungs (a broader `AccessContext`),
  // but `/api/files/tags/toggle` resolves manage through a narrower, file-owner-centric actor
  // ({ userId, isAdmin } - see toggleTags.ts) that does not resolve those rungs. Without this
  // second filter, an org admin who is not the lake's creator would see the lake in the menu and
  // get a bare "Request failed" toast on click.
  const { data: dataLakes } = useGetDataLakes(isAdminFeatureEnabled('EnableDataLakes'));
  const manageableLakes = useMemo(
    () => dataLakes?.filter(l => l.canManage && (currentUser?.isAdmin || l.isOwn)) ?? [],
    [dataLakes, currentUser?.isAdmin]
  );
  const { mutateAsync: addFilesToLake } = useAddFilesToLake();
  const { mutateAsync: deleteFiles } = useBulkDeleteFiles();

  const availableOptions = fileTags?.filter(tag => !filter.filters?.tags?.includes(tag.name)) || [];

  const hasFilters = hasUserFilters(filter);
  // Wording only: a locked filter narrows the result too, but layout and the tag row follow `hasFilters`.
  const isNarrowed = hasFilters || hasLockedFilters(lockedFilters);

  const allFiles = data?.data || [];
  const totalFiles = data?.total || 0;
  const totalPages = Math.ceil(totalFiles / FILES_PER_PAGE);

  // `data.total` is the filtered count, so with a filter active an empty result must not read as "no files".
  const searchTerm = filter.search?.trim() ?? '';
  const emptyDescription = searchTerm
    ? `No files match "${searchTerm}"`
    : isNarrowed
      ? 'No files match your filters'
      : 'You have no files';

  // What Select All should select for the currently active tab: the Overview tab only
  // ever shows the "Recent" files, not the full paginated list.
  const selectableFiles = viewAction.viewMode === 'home' ? recentFiles : allFiles;

  // Selection is shared global state that persists across tab switches, but Overview
  // ("recent") and List/Grid ("paginated") show different file sets - carrying a
  // selection across that boundary produces a count/checkmarks that don't match what's
  // visible. Clear on crossing that boundary, but not when merely toggling List<->Grid,
  // which show the same underlying list and where a persisted selection is useful.
  //
  // Page and sort are part of that boundary for the same reason: `allFiles` is ONE page of the
  // query, so paging or re-sorting replaces the visible set while the id set survives. Every bulk
  // action but the tag menu resolves ids through `filesById`, which holds only what is on screen,
  // so a selection outliving its page shrinks without the count that drives the UI shrinking with
  // it. `handleFilterChange` clears for exactly this reason; page and sort are the same boundary.
  const selectionScope =
    viewAction.viewMode === 'home' ? 'recent' : `paginated:${currentPage}:${sortField}:${sortDirection}`;
  const selectionScopeRef = useRef(selectionScope);
  useEffect(() => {
    if (selectionScopeRef.current !== selectionScope) {
      setSelectedIds(new Set<string>());
      selectionScopeRef.current = selectionScope;
    }
  }, [selectionScope, setSelectedIds]);

  // Files can be selected from either list (Overview's recentFiles or the paginated
  // allFiles), so bulk actions must resolve selections against both, not just allFiles.
  //
  // recentFiles is merged ONLY on Overview, because that is the only view where its query is
  // enabled. Elsewhere it is disabled, and invalidateQueries refetches active observers only - so
  // its cache keeps whatever tags the files had when Overview was last open, indefinitely (the
  // observer stays mounted, so it is not garbage-collected either). Merging it second would let
  // those stale objects WIN the id collision, and a membership decision read off them sees no
  // lake tag on a file that already has one - which inverts a second add into a silent bulk
  // remove. Selection cannot span the two lists anyway; `selectionScope` above clears it on
  // switch.
  const filesById = useMemo(() => {
    const m = new Map<string, IFabFileDocument>();
    for (const f of allFiles) m.set(f.id, f);
    if (viewAction.viewMode === 'home') for (const f of recentFiles) m.set(f.id, f);
    return m;
  }, [allFiles, recentFiles, viewAction.viewMode]);
  const selectedFiles = Array.from(selectedIds)
    .map(id => filesById.get(id))
    .filter((f): f is IFabFileDocument => Boolean(f));

  // Subscribe to WebSocket updates for file vectorization status
  useEffect(() => {
    const unsubscribe = subscribeToAction('update_file_chunk_vector_status', async msg => {
      if (msg.action !== 'update_file_chunk_vector_status') return;

      // Invalidate fabFiles queries to trigger a refetch and update the UI
      queryClient.invalidateQueries({ queryKey: fabFileKeys.all, exact: false });
    });

    return () => {
      unsubscribe();
    };
  }, [subscribeToAction, queryClient]);

  // Subscribe to WebSocket updates for the async upload content-moderation scan.
  // Flips a file's "Scanning..." placeholder to the real image (or blocked message) once the
  // scan resolves, mirroring the vectorization-status subscription above.
  useEffect(() => {
    const unsubscribe = subscribeToAction('image_moderation_status', async msg => {
      if (msg.action !== 'image_moderation_status') return;

      queryClient.invalidateQueries({ queryKey: fabFileKeys.all, exact: false });
    });

    return () => {
      unsubscribe();
    };
  }, [subscribeToAction, queryClient]);

  const handleSortChange = (field: 'fileName' | 'fileSize' | 'createdAt', direction: 'asc' | 'desc') => {
    setSortField(field);
    setSortDirection(direction);
    setCurrentPage(1);
  };

  function handleSelectAll() {
    if (selectedIds.size > 0) {
      setSelectedIds(new Set<string>());
      return;
    }
    setSelectedIds(new Set(selectableFiles.map(f => f.id)));
  }

  function handleAdd() {
    // Embedded pickers supply their own primary action (e.g. add-to-project); the global
    // browser falls through to the session/workbench add below.
    if (config.onAdd) {
      config.onAdd(selectedFiles);
      setSelectedIds(new Set<string>());
      setOpen(false);
      return;
    }

    const { setWorkBenchFiles } = useWorkBenchStore.getState();

    const requestedFiles = selectedFiles.filter(f => !workBenchFiles.some(w => w.id === f.id));

    // Generated audio/video can be browsed and replayed but is never attachable to a chat: no model
    // accepts it as input. Filter it out of the workbench add with a toast. (The backend chokepoint in
    // processFileInParallel is the authoritative guard; this is UX-level.)
    const mediaFiles = requestedFiles.filter(f => isMediaOnlyMimeType(f.mimeType));
    const applicableFiles = requestedFiles.filter(f => !isMediaOnlyMimeType(f.mimeType));
    if (mediaFiles.length) {
      toast.error(
        mediaFiles.length === 1
          ? `"${mediaFiles[0].fileName}" is a media file and can't be added to a chat.`
          : `${mediaFiles.length} media files can't be added to a chat.`
      );
    }
    if (applicableFiles.length === 0) {
      setSelectedIds(new Set<string>());
      return;
    }

    // Check if any images are too large for current model (legacy files only)
    const currentModelInfo = modelInfo?.find(m => m.id === model);
    const modelBackend = currentModelInfo?.backend;
    const MAX_IMAGE_SIZE_MB = 3.5;

    // Models that require base64 encoding (have size limits)
    if (
      modelBackend &&
      (modelBackend.includes('anthropic') || modelBackend.includes('gemini') || modelBackend === 'bedrock')
    ) {
      // Check for oversized images first
      const oversizedImage = applicableFiles.find(fabFile => {
        if (fabFile.mimeType?.startsWith('image/')) {
          const fileSizeMB = fabFile.fileSize / (1024 * 1024);
          return fileSizeMB > MAX_IMAGE_SIZE_MB;
        }
        return false;
      });

      if (oversizedImage) {
        const fileSizeMB = oversizedImage.fileSize / (1024 * 1024);
        toast.error(
          `⚠️ Image "${oversizedImage.fileName}" (${fileSizeMB.toFixed(1)}MB) is too large for ${modelBackend.toUpperCase()}\n\nMax: 3.5MB. Delete this file and re-upload to auto-resize.`,
          { duration: 8000 }
        );
        return;
      }
    }

    const fileNames = applicableFiles.map(f => f.fileName).join(', ');
    // A tour step after adding a file says "Press Send", and the default bottom-right toast sits on Send.
    const toastOptions = isCoreTutorialWalkActive() ? { position: 'top-center' as const } : undefined;
    const newWorkBenchFiles = [...workBenchFiles, ...applicableFiles];
    const knowledgeIds = newWorkBenchFiles.map(f => f.id);

    // Optimistic update
    setWorkBenchFiles(currentSessionId ?? '', newWorkBenchFiles);

    if (currentSession && currentSession.id === currentSessionId) {
      const { id: sessionId, name } = currentSession;
      const sessionName = formatSessionTitle(name);
      const reportFailedFiles = (files: IFabFileDocument[]) => {
        const failedIds = new Set(files.map(file => file.id));
        setWorkBenchFiles(sessionId, current => current.filter(file => !failedIds.has(file.id)));
        toast.error(
          t('file_browser.add_to_session_error', {
            fileNames: files.map(file => file.fileName).join(', '),
            sessionName,
            interpolation: { escapeValue: false },
          }),
          toastOptions
        );
      };

      // The modal unmounts before the save settles. The mutation promise outlives that observer.
      void updateSession.mutateAsync({ id: sessionId, knowledgeIds }).then(
        savedSession => {
          const savedIds = new Set(savedSession.knowledgeIds?.map(id => id.toLowerCase()));
          const addedFiles = applicableFiles.filter(file => savedIds.has(file.id.toLowerCase()));
          const failedFiles = applicableFiles.filter(file => !savedIds.has(file.id.toLowerCase()));
          if (addedFiles.length > 0) {
            toast.success(
              t('file_browser.add_to_session_success', {
                fileNames: addedFiles.map(file => file.fileName).join(', '),
                sessionName,
                interpolation: { escapeValue: false },
              }),
              toastOptions
            );
          }
          if (failedFiles.length > 0) reportFailedFiles(failedFiles);
        },
        () => reportFailedFiles(applicableFiles)
      );
    }
    toast.success(
      t('file_browser.add_file_success', { fileNames, interpolation: { escapeValue: false } }),
      toastOptions
    );

    setSelectedIds(new Set<string>());
    setOpen(false);
  }

  async function handleDelete() {
    // Embedded pickers can override delete (e.g. remove-from-project) so the files
    // themselves are never destroyed from the picker.
    if (config.onDelete) {
      const ids = Array.from(selectedIds);
      if (ids.length === 0) return;
      const onDelete = config.onDelete;
      confirm({
        title: `Remove ${ids.length} file(s)`,
        description: 'Remove the selected files from this list? The files themselves are not deleted.',
        type: 'warning',
        okLabel: 'Remove',
        onOk: async () => {
          onDelete(ids);
          setSelectedIds(new Set<string>());
        },
      });
      return;
    }

    // Every selected id went stale under us, so the counts below would all be zero and there is no
    // honest confirmation to put in front of the user. Drop the ids as well as bailing: the toast
    // asks the user to reselect, and a chip still showing the stale count contradicts it.
    if (selectedFiles.length === 0) {
      setSelectedIds(new Set<string>());
      toast.error(t('file_browser.selection_stale'));
      return;
    }

    // Partition selected files into owned vs shared
    const ownedCount = selectedFiles.filter(f => f.userId === currentUser?.id).length;
    const sharedCount = selectedFiles.filter(f => f.userId !== currentUser?.id).length;

    let title: string;
    let description: string;
    let type: 'danger' | 'warning' = 'danger';

    if (sharedCount === 0) {
      title = `Delete ${ownedCount} file(s)`;
      description = 'Are you sure you want to delete these files?';
    } else if (ownedCount === 0) {
      title = `Remove ${sharedCount} shared file(s)`;
      description =
        "Direct shares will be removed from your library. Files available through shared or read-only access will remain visible. The owners' copies are not affected.";
      type = 'warning';
    } else {
      title = `Delete ${ownedCount} file(s) and remove ${sharedCount} shared file(s)`;
      description = `This will delete ${ownedCount} file(s) you own and remove direct shares from your library. Files available through shared or read-only access will remain visible. The shared files' owners are not affected.`;
    }

    confirm({
      title,
      description,
      type,
      onOk: async () => {
        // Destroy exactly what the counts above were built from, never the raw id set: an id that
        // did not resolve is one this dialog never described. The scope key clears a selection when
        // its page or sort changes, but a refetch can still drop a file from the current page while
        // it stays selected. Under-deleting is recoverable; deleting an unnamed file is not.
        await deleteFiles(selectedFiles.map(f => f.id));
        setSelectedIds(new Set<string>());
      },
    });
  }

  function handleFilterChange(filter: ISearchFabFilesParams) {
    setFilter(filter);
    setCurrentPage(1);
    setSelectedIds(new Set<string>());

    // Auto-switch to list view when filters are applied from Home or Tags
    if (hasUserFilters(filter) && (viewAction.viewMode === 'home' || viewAction.viewMode === 'tags')) {
      setViewActions({ ...viewAction, viewMode: 'list' });
    }
  }

  function handleBulkShare() {
    if (selectedIds.size === 0) {
      toast.error('Please select files to share');
      return;
    }
    setShowBulkShareModal(true);
  }

  function handleFileFilterChange(filterType: 'all' | 'shared' | 'curated') {
    handleFilterChange({
      ...filter,
      filters: {
        ...(filter.filters || {}),
        shared: filterType === 'shared' ? true : undefined,
        curated: filterType === 'curated' ? true : undefined,
      },
    });
  }

  // Upload handlers for mobile
  const handleUploadFiles = (files: File[]) => {
    createFile.mutate(
      files.map(file => ({
        file,
        type: KnowledgeType.FILE,
        fileName: file.name,
        mimeType: file.type,
        fileSize: file.size,
      }))
    );
  };

  const handleAddFromUrl = () => {
    setOpenUrlModal(true);
  };

  const handleCreateKnowledge = () => {
    setSelectedFabFileId(null);
    setViewOnly(false);
    setKnowledgeOpen(true);
  };

  const isLoading = isLoadingAllFiles;

  // Must stay in sync with `isChangingPage` in Browser/List.tsx so the bottom-bar Prev/Next and
  // the list-view Prev/Next disable on the same signal. keepPreviousData leaves isLoading false
  // mid-page-change, and isFetching would also trip on the background WebSocket-driven
  // ['fabFiles'] refetches below, which leave the visible page current.
  const isChangingPage = isLoading || isPlaceholderData;

  // Add handler for tag sidebar actions
  const handleTagSidebarClick = (tagName: string) => {
    const currentTags = filter.filters?.tags || [];
    const isTagActive = currentTags.includes(tagName);

    if (isTagActive) {
      // Remove tag from filter
      handleFilterChange({
        ...filter,
        filters: {
          ...(filter.filters || {}),
          tags: currentTags.filter(t => t !== tagName),
        },
      });
    } else {
      // Add tag to filter
      handleFilterChange({
        ...filter,
        filters: {
          ...(filter.filters || {}),
          tags: [...currentTags, tagName],
        },
      });
    }
  };

  // Add handler for clearing all active tags
  const handleClearAllTags = () => {
    handleFilterChange({
      ...filter,
      filters: {
        ...(filter.filters || {}),
        tags: [],
      },
    });
  };

  // The tag-filter row belongs to the filtered view only, and List renders it only when all four
  // props are supplied - so gate the props, not the list's render site (see the note at the list).
  const tagFilterProps: Pick<
    FileBrowserListProps,
    'availableTagOptions' | 'selectedTags' | 'onTagsChange' | 'onClearAll'
  > = hasFilters
    ? {
        availableTagOptions: availableOptions,
        selectedTags: filter.filters?.tags || [],
        onTagsChange: tags => handleFilterChange({ ...filter, filters: { ...(filter.filters || {}), tags } }),
        onClearAll: handleClearAllTags,
      }
    : {};

  const handleAddTagToFiles = async (tagId: string, fileIds: string[]) => {
    try {
      const tag = fileTags?.find(t => t.id === tagId);
      if (!tag) return;

      await toggleTagToFiles({
        ids: fileIds,
        tags: [tag],
      });
      // Success/error toasts are owned by useToggleTagToFiles; no local toast here (avoids duplicates).
    } catch (error) {
      console.error('Failed to add tag to files:', error);
    }
  };

  const handleCreateTagFromSidebar = () => {
    setShowTagModal(true);
  };

  return (
    <>
      <Box
        className="file-browser-content-container"
        sx={{
          display: 'flex',
          flexDirection: 'column',
          gap: { xs: '8px', md: '20px' },
          height: '100%',
          justifyContent: 'space-between',
          padding: { xs: '0', md: '32px 32px 0 32px' },
          filter: isTagSidebarOpen ? 'blur(2px)' : 'none',
          backgroundColor: theme => theme.palette.background.body,
        }}
      >
        <Box sx={{ display: { xs: 'block', md: 'none' } }}>
          <MobileTopBar
            title="File Browser"
            onClose={closable === false ? undefined : () => setOpen(false)}
            rightContent={
              <Button
                onClick={() => setIsTagSidebarOpen(!isTagSidebarOpen)}
                variant="outlined"
                color="neutral"
                startDecorator={<LocalOfferIcon />}
                sx={{
                  minHeight: '32px',
                  px: 2,
                  py: 0,
                  color: 'text.primary',
                  fontSize: '14px',
                  fontWeight: '400',
                  '& .MuiSvgIcon-root': {
                    fontSize: '12px',
                  },
                }}
              >
                Tags
              </Button>
            }
          />
        </Box>

        <Stack
          className="file-browser-content-main"
          gap={{ xs: '16px', md: '24px' }}
          sx={{
            display: 'flex',
            flexDirection: 'column',
            flex: 1,
            minHeight: 0,
            overflow: 'hidden',
            px: { xs: 2, md: 0 },
          }}
        >
          {/* Mobile Search and Filter Section */}
          <MobileSearchFilter
            searchValue={filter.search || ''}
            onSearchChange={value => handleFilterChange({ ...filter, search: value })}
            sortField={sortField}
            sortDirection={sortDirection}
            onSortChange={(field, direction) => {
              setSortField(field);
              setSortDirection(direction);
              setCurrentPage(1);
            }}
            fileFilterType={
              filter.filters?.shared === true ? 'shared' : filter.filters?.curated === true ? 'curated' : 'all'
            }
            onFileFilterChange={handleFileFilterChange}
            generatedOnly={filter.filters?.generated === true}
            onGeneratedChange={
              isSourceLocked ? undefined : generated => handleFilterChange(withGeneratedFilter(filter, generated))
            }
            fileTypeValue={filter.filters?.type || 'all'}
            onFileTypeChange={
              isTypeLocked
                ? undefined
                : type => {
                    handleFilterChange({
                      ...filter,
                      filters: {
                        ...filter.filters,
                        type: isFabFileTypeFilter(type) ? type : undefined,
                      },
                    });
                  }
            }
            onUploadFiles={handleUploadFiles}
            onAddFromUrl={handleAddFromUrl}
            onCreateKnowledge={handleCreateKnowledge}
            onCreateDataLake={isAdminFeatureEnabled('EnableDataLakes') ? openDataLakeManager : undefined}
            isUploading={createFile.isPending}
          />

          {/* Mobile View Mode Toggle */}
          <Box sx={{ display: { xs: 'block', md: 'none' } }}>
            <FileBrowserViewActions
              value={viewAction}
              onChange={f => {
                setNavigatedFromTags(false);
                setViewActions(f);
              }}
            />
          </Box>

          <Stack
            className="file-browser-content-header-row"
            sx={{
              flexDirection: { xs: 'column', md: 'row' },
              gap: { xs: '12px', md: '20px' },
              alignItems: { xs: 'stretch', md: 'center' },
            }}
          >
            <Box
              className="file-browser-content-header"
              sx={{
                flex: { md: 1 },
              }}
            >
              <Typography
                className="file-browser-content-title"
                level="body-lg"
                sx={{
                  color: 'text.primary',
                  fontSize: { xs: '18px', md: '20px' },
                  fontWeight: '400',
                  lineHeight: '150%',
                  marginBottom: '2px',
                }}
              >
                <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
                  {isNarrowed ? 'Matching Files' : 'Total Files'} - {totalFiles}
                  <FieldTooltip
                    ariaLabel="Help: Files count"
                    content={`${isNarrowed ? 'This is the number of your files matching the current search and filters.' : 'This is the number of unique files you own.'} Workspace counts below show how many of your files belong to each tag namespace - a single file can appear in multiple workspaces if it has tags from different namespaces, so workspace totals may add up to more than this number.`}
                    placement="bottom-start"
                    iconSize={16}
                  />
                </Box>
              </Typography>
              <Typography
                className="file-browser-content-subtitle"
                level="body-xs"
                sx={{
                  color: 'fileBrowser.lightTextColor',
                  fontSize: { xs: '12px', md: '16px' },
                  fontWeight: '400',
                  lineHeight: '150%',
                }}
              >
                {filter.filters?.shared === true
                  ? 'Files that have been shared with you by other users'
                  : filter.filters?.curated === true
                    ? 'Curated notebooks generated from your AI conversations'
                    : 'Tap to select one or more files and add them to your notebook session'}
              </Typography>
            </Box>

            <Box
              className="file-browser-content-storage"
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                maxWidth: { xs: '100%', md: '430px' },
                flex: { xs: 0, md: 1 },
                mt: { xs: '0px', md: '8px' },
              }}
            >
              <FileStorageBar
                currentStorageInBytes={currentUser?.currentStorageSize ?? 0}
                storageLimitInBytes={storageLimitToBytes(currentUser?.storageLimit ?? DEFAULT_STORAGE_LIMIT_MB)}
              />
              <StorageBreakdown />
            </Box>
          </Stack>

          {/* Desktop toolbar: sized by the dialog's width, not the viewport's, since it renders in dialogs of
              different widths. */}
          <Box
            className="file-browser-desktop-actions"
            sx={{ display: { xs: 'none', md: 'block' }, containerType: 'inline-size' }}
          >
            <Box
              sx={{
                display: 'grid',
                alignItems: 'center',
                gap: '10px',
                gridTemplateColumns: 'minmax(0, 1fr)',
                gridTemplateAreas: '"views" "actions" "filters"',
                [`@container (min-width: ${TOOLBAR_TWO_ROW_MIN_WIDTH_PX}px)`]: {
                  gridTemplateColumns: 'auto minmax(0, 1fr)',
                  gridTemplateAreas: '"views actions" "filters filters"',
                },
                [`@container (min-width: ${TOOLBAR_SINGLE_ROW_MIN_WIDTH_PX}px)`]: {
                  // globals.css sets `min-width: 0` on everything, so without this floor the filters column
                  // collapses and its controls overlap the actions.
                  gridTemplateColumns: 'auto minmax(min-content, 1fr) auto',
                  gridTemplateAreas: '"views filters actions"',
                },
              }}
            >
              <Box sx={{ gridArea: 'views' }}>
                <FileBrowserViewActions
                  value={viewAction}
                  onChange={f => {
                    setNavigatedFromTags(false);
                    setViewActions(f);
                  }}
                />
              </Box>
              <Box data-testid="file-browser-toolbar-filters" sx={{ gridArea: 'filters', display: 'flex' }}>
                <FileBrowserFilter
                  value={filter}
                  onChange={handleFilterChange}
                  hideType={isTypeLocked}
                  hideSource={isSourceLocked}
                />
              </Box>
              <Stack
                direction="row"
                gap="10px"
                data-testid="file-browser-toolbar-actions"
                sx={{
                  gridArea: 'actions',
                  // Keep each action at its full label width; globals.css `min-width: 0` would otherwise let the
                  // grid squeeze them until labels clip or wrap.
                  whiteSpace: 'nowrap',
                  '& > *': { flexShrink: 0 },
                  [`@container (min-width: ${TOOLBAR_TWO_ROW_MIN_WIDTH_PX}px)`]: { justifySelf: 'end' },
                }}
              >
                {isResearchEngineFeatureEnabled && <ResearchEngineModal />}
                <UploadDropdown isLoading={isLoading} />
                <GenerateAudioButton />
              </Stack>
            </Box>
          </Box>

          {showLibraryFilters && (
            <LibraryFilterBar
              value={filter}
              onChange={handleFilterChange}
              lockedFilters={lockedFilters}
              showModelFilter={config.enableModelFilter}
              showStarredFilter={config.enableStar}
            />
          )}

          {viewAction.viewMode === 'home' && (
            <HomeViewPanel
              selectedIds={selectedIds}
              recentFiles={recentFiles}
              isLoadingRecent={isLoadingRecent}
              onNavigateToNamespace={namespace => {
                if (namespace) {
                  setTagViewInitialNamespace(namespace);
                } else {
                  setTagViewInitialNamespace(undefined);
                }
                setViewActions({ ...viewAction, viewMode: 'tags' });
              }}
              onFileSelect={fileId => {
                const newSet = new Set(selectedIds);
                if (newSet.has(fileId)) {
                  newSet.delete(fileId);
                } else {
                  newSet.add(fileId);
                }
                setSelectedIds(newSet);
              }}
            />
          )}

          {viewAction.viewMode === 'tags' && (
            <TagViewPanel
              key={tagViewInitialNamespace}
              initialNamespace={tagViewInitialNamespace}
              onFilterByTag={tagName => {
                setTagViewInitialNamespace(undefined);
                setNavigatedFromTags(true);
                setViewActions({ ...viewAction, viewMode: 'list' });
                handleFilterChange({
                  ...filter,
                  filters: { ...(filter.filters || {}), tags: [tagName] },
                });
              }}
            />
          )}

          {/* Filtered and unfiltered share ONE list render site. React reconciles children by
              position, so hosting the list in two sibling branches switched on hasFilters made the
              first committed search keystroke unmount the whole subtree and mount a fresh one -
              wiping per-row local state, including an open inline rename (Item.tsx `editMode`).
              keepPreviousData in usePaginatedSearchFabFiles preserves the rows' data, not the
              components holding that state, so the single render site is what keeps rename alive.
              Anything added here must stay position-stable across the hasFilters flip: gate props
              and siblings on it, never which branch renders the list. */}
          {viewAction.viewMode !== 'tags' && viewAction.viewMode !== 'home' && (
            <Stack
              direction="column"
              gap={{ xs: '16px', md: '20px' }}
              sx={{ flex: 1, minHeight: 0, height: '100%', mb: 2 }}
            >
              {hasFilters && navigatedFromTags && (
                <Chip
                  data-testid="back-to-tags-chip"
                  variant="soft"
                  color="primary"
                  size="sm"
                  startDecorator={<ArrowBackIcon sx={{ fontSize: 16 }} />}
                  onClick={() => {
                    setNavigatedFromTags(false);
                    setViewActions({ ...viewAction, viewMode: 'tags' });
                    handleFilterChange({ ...filter, filters: { ...(filter.filters || {}), tags: [] } });
                  }}
                  sx={{ alignSelf: 'flex-start', cursor: 'pointer' }}
                >
                  Back to Tags
                </Chip>
              )}
              <Stack
                component="div"
                sx={{
                  flex: 1,
                  minHeight: 0,
                  overflow: 'hidden',
                  position: 'relative',
                  gap: { xs: '16px', md: '20px' },
                }}
              >
                <FileBrowserList
                  files={allFiles}
                  fileTags={fileTags}
                  viewType={viewAction.viewMode as 'list' | 'grid'}
                  emptyDescription={emptyDescription}
                  emptyAction={
                    searchTerm ? (
                      <Button
                        data-testid="file-browser-clear-search-btn"
                        variant="outlined"
                        color="neutral"
                        size="sm"
                        onClick={() => handleFilterChange({ ...filter, search: '' })}
                      >
                        Clear search
                      </Button>
                    ) : undefined
                  }
                  sortField={sortField}
                  sortDirection={sortDirection}
                  onSortChange={handleSortChange}
                  isLoading={isLoading}
                  isPlaceholderData={isPlaceholderData}
                  fileFilterType={
                    filter.filters?.shared === true ? 'shared' : filter.filters?.curated === true ? 'curated' : 'all'
                  }
                  onFileFilterChange={handleFileFilterChange}
                  onOpenTagManager={() => setIsTagSidebarOpen(!isTagSidebarOpen)}
                  {...tagFilterProps}
                  currentPage={currentPage}
                  totalPages={totalPages}
                  onPageChange={setCurrentPage}
                />
              </Stack>
            </Stack>
          )}
        </Stack>

        <Box
          className="file-browser-bottom-bar"
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: { xs: '0 16px', md: '0' },
            borderTop: '1px solid',
            borderTopColor: 'fileBrowser.bottomBar.borderTop',
            borderBottomLeftRadius: { xs: 0, md: '8px' },
            borderBottomRightRadius: { xs: 0, md: '8px' },
            maxHeight: { xs: 'auto', md: '60px' },
            minHeight: { xs: '56px', md: '60px' },
            flexShrink: 0,
          }}
        >
          {/* Selected Files Count Badge - Mobile Only */}
          {selectedIds.size > 0 && (
            <Box
              sx={{
                display: { xs: 'flex', md: 'none' },
                alignItems: 'center',
              }}
            >
              <Typography
                level="body-sm"
                sx={{
                  color: 'text.primary',
                  fontSize: '12px',
                  opacity: 0.75,
                }}
              >
                {selectedIds.size} file(s) {t('selected')}
              </Typography>
            </Box>
          )}

          <FileBrowserActions
            tags={fileTags || []}
            onTag={async tag => {
              // The one bulk action that posts raw ids rather than resolving through `filesById`.
              // Bounded, not an oversight: this menu is fed by FileTag documents, and tagService
              // refuses both membership tag names and registered lake prefixes at create time, so
              // no lake tag can reach it - the worst case is toggling an ordinary tag on a file
              // that has dropped off the page, undone in one click.
              await toggleTagToFiles({
                ids: Array.from(selectedIds),
                tags: [tag],
              });
            }}
            lakes={manageableLakes}
            onAddToLake={async lake => {
              // /api/files/tags/toggle TOGGLES the meta-tag - reposting it for a file already a
              // member would REMOVE that file (and its content-prefix tags with it, unrecoverably;
              // see addFileToLake's docblock). Filter to non-members here so this door can only add.
              // Built from selectedFiles (files this component actually resolved and inspected),
              // never from the raw selectedIds set - a selection can outlive filesById's current
              // page, and an unresolved id must never reach the toggle door unchecked.
              if (selectedFiles.length !== selectedIds.size) {
                toast.error(t('file_browser.selection_not_resolved'));
                return;
              }
              const alreadyMemberIds = new Set(
                selectedFiles.filter(f => (f.tags ?? []).some(t => t.name === lake.datalakeTag)).map(f => f.id)
              );
              const idsToAdd = selectedFiles.filter(f => !alreadyMemberIds.has(f.id)).map(f => f.id);
              if (idsToAdd.length === 0) {
                toast.info(t('file_browser.already_lake_members'));
                return;
              }
              await addFilesToLake({ fileIds: idsToAdd, lake, skippedCount: alreadyMemberIds.size });
            }}
            hasSelectedAll={selectedIds.size === selectableFiles.length}
            selectedCount={selectedIds.size}
            onSelectAll={handleSelectAll}
            onDelete={handleDelete}
            onAdd={handleAdd}
            addButtonLabelKey={config.addButtonLabelKey}
            onShare={handleBulkShare}
            currentPage={currentPage}
            totalPages={totalPages}
            onPageChange={viewAction.viewMode === 'home' ? undefined : setCurrentPage}
            isLoadingPage={isChangingPage}
          />
        </Box>

        {/* Bulk Share Modal */}
        {showBulkShareModal && (
          <ShareDocumentModal
            files={selectedFiles}
            type={InviteType.FabFile}
            open={showBulkShareModal}
            onClose={() => {
              setShowBulkShareModal(false);
              setSelectedIds(new Set<string>());
            }}
          />
        )}

        {/* Individual File Share Modal */}
        {fileToShare && (
          <ShareDocumentModal
            onClose={() => setFileToShare(null)}
            open={true}
            id={fileToShare.id}
            name={fileToShare.fileName}
            type={InviteType.FabFile}
            users={fileToShare.users}
            ownerId={fileToShare.userId}
          />
        )}

        {/* Tag Creation Modal */}
        <Modal
          className="file-browser-tag-modal"
          open={showTagModal}
          onClose={isPendingCreateTag ? undefined : () => setShowTagModal(false)}
        >
          <ModalDialog
            className="file-browser-tag-modal-dialog"
            sx={{ width: '480px', maxHeight: '90vh', overflow: 'auto' }}
          >
            <Box
              style={{
                justifyContent: 'center',
                alignItems: 'center',
                display: 'flex',
                flexDirection: 'column',
                padding: '8px',
              }}
            >
              <ModalClose />

              <Typography
                className="file-browser-tag-modal-title"
                level="title-lg"
                sx={{
                  color: 'text.primary',
                  fontWeight: '400',
                  size: '20px',
                  lineHeight: '150%',
                  margin: '8px 0px 8px 0px',
                }}
              >
                Create a New Tag
              </Typography>

              <Typography
                className="file-browser-tag-modal-subtitle"
                level="body-sm"
                sx={{
                  color: 'fileBrowser.createTag.secondaryText',
                  fontWeight: '400',
                  size: '14px',
                  lineHeight: '130%',
                  mb: '8px',
                }}
              >
                Design a beautiful tag to organize your files effortlessly.
              </Typography>

              <TagForm
                onSubmit={tag => {
                  createTag(tag).then(() => {
                    setShowTagModal(false);
                  });
                }}
                submitting={isPendingCreateTag}
              />
            </Box>
          </ModalDialog>
        </Modal>
      </Box>

      {/* Tag Sidebar - Outside the main content area */}
      <TagSidebar
        tags={fileTags || []}
        isOpen={isTagSidebarOpen}
        onToggle={() => setIsTagSidebarOpen(!isTagSidebarOpen)}
        onTagClick={handleTagSidebarClick}
        onClearAllTags={handleClearAllTags}
        activeTags={filter.filters?.tags || []}
        onCreateTag={handleCreateTagFromSidebar}
        selectedFileIds={selectedIds}
        onAddTagToFiles={handleAddTagToFiles}
      />

      {/* URL Modal for mobile upload */}
      <CreateKnowledgeFromUrl openModal={openUrlModal} setOpenModal={setOpenUrlModal} modalOnly={true} />
    </>
  );
};

export const UploadDropdown: FC<{ isLoading: boolean }> = ({ isLoading }) => {
  const createFile = useCreateFabFile();
  const openDataLakeManager = useDataLakeWizardStore(s => s.openManager);
  // Hide the Data Lakes manager entry when the feature is off, matching the rest
  // of the data-lake surface (CreateDataLakeButton etc).
  const { isFeatureEnabled } = useAdminSettingsCache();
  const [openUrl, setOpenUrl] = useState(false);
  const [setKnowledgeOpen, setSelectedFabFileId, setViewOnly] = useKnowledgeModal(
    useShallow(state => [state.setOpen, state.setSelectedFabFileId, state.setViewOnly] as const)
  );

  const handleUploadFiles = (files: File[]) => {
    createFile.mutate(
      files.map(file => ({
        file,
        type: KnowledgeType.FILE,
        fileName: file.name,
        mimeType: file.type,
        fileSize: file.size,
      }))
    );
  };

  const handleAddFromUrl = () => {
    setOpenUrl(true);
  };

  const handleCreateKnowledge = () => {
    setSelectedFabFileId(null);
    setViewOnly(false);
    setKnowledgeOpen(true);
  };

  return (
    <>
      <UploadActionsSelect
        onUploadFiles={handleUploadFiles}
        onAddFromUrl={handleAddFromUrl}
        onCreateKnowledge={handleCreateKnowledge}
        onCreateDataLake={isFeatureEnabled('EnableDataLakes') ? openDataLakeManager : undefined}
        isUploading={createFile.isPending}
        variant="desktop"
      />
      <CreateKnowledgeFromUrl openModal={openUrl} setOpenModal={setOpenUrl} modalOnly={true} />
    </>
  );
};

export default FileBrowserContent;
