import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, DialogActions, DialogContent, DialogTitle, Modal, ModalDialog, Typography } from '@mui/joy';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import DataLakeChatTree from './DataLakeChatTree';
import DataLakeLakePicker from './DataLakeLakePicker';
import DataLakeTreeEmptyState from './DataLakeTreeEmptyState';
import { UNCATEGORIZED_KEY } from './DataLakeTreeView';
import { resolveEmptyVariant } from './resolveEmptyVariant';
import { prefixSegments } from '@client/app/components/DataLakeWizard/manager/shared';
import { scopeTagCountsToLakes, seedEmptyLakeTags } from './scopeTagCountsToLakes';
import SelectedLakeHeader from './SelectedLakeHeader';
import ActiveLakeScopeStrip from './ActiveLakeScopeStrip';
import { lakeIdsForTags, tagsForLakeIds } from './tagsForLakeIds';
import DataLakeRailViewer from './DataLakeRailViewer';
import { resolveManageableLake } from './resolveManageableLake';
import { isDraftLake } from './lakeVisibility';
import { DataLakeNavProvider } from './dataLakeNavContext';
import { useDataLakeSurface } from '@client/app/components/datalake/surfaceTokens';
import { useUser } from '@client/app/contexts/UserContext';
import { useSessions, useWorkBenchActions, useWorkBenchFiles } from '@client/app/contexts/SessionsContext';
import useSetDataLakeMode from '@client/app/hooks/useSetDataLakeMode';
import { useIsMobile } from '@client/app/hooks/useIsMobile';
import { rejectUnscannedImage, useNotebookContextFiles } from '@client/app/hooks/useNotebookContextFiles';
import { useActiveNotebook } from '@client/app/hooks/useActiveNotebook';
import useSetLakeScope from '@client/app/hooks/useSetLakeScope';
import useSetIncludeLibraryFiles from '@client/app/hooks/useSetIncludeLibraryFiles';
import { usePendingLakeScope } from '@client/app/hooks/usePendingLakeScope';
import useSessionLayout, { openFileInChatViewer, setSessionLayout } from '@client/app/hooks/useSessionLayout';
import type { DefaultLayoutType } from '@client/app/hooks/useSessionLayout';
import { useNotebookLayout } from '@client/app/components/layouts/Notebook';
import {
  useGetDataLakeArticles,
  useGetDataLakesWithRetrievability,
  useGetDataLakeTagCounts,
  useGetScopedDataLakeTagCounts,
  useRefreshLakePickerReads,
  useGetDataLakeUncategorizedFiles,
  useRemoveFileFromDataLake,
} from '@client/app/hooks/data/dataLakes';
import type { DataLakeBrowseSource } from '@client/app/hooks/data/dataLakes';
import {
  buildTagTree,
  getNodeAtPath,
  getNodesAtPath,
} from '@client/app/components/Files/Browser/TagView/parseTagNamespace';
import DataLakeIngestPickerModal from '@client/app/components/DataLakeWizard/DataLakeIngestPickerModal';
import { RemoveFileFromLakeCopy } from '@client/app/components/DataLakeWizard/RemoveFileFromLakeDialog';
import { toWizardTargetLake, useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { readDroppedItems } from '@client/app/utils/dropReader';
import { toast } from 'sonner';
import {
  type IFabFileDocument,
  type ManageableDataLakeConfig,
  type RetrievabilityLabeledDataLake,
} from '@bike4mind/common';

/**
 * The Data Lake surface: a browse tree beside a chat (main app + premium /opti). File rows carry
 * explicit actions (attach to chat, view, remove from lake) - browsing never mutates the chat.
 * Exposes the tree's richest branches + navigate to the chatSlot via DataLakeNavProvider so a host
 * idle pane (e.g. the sonar) can drive the tree.
 *
 * This is the ONLY Data Lake browse surface. The standalone /data-lakes page was a second
 * implementation of the same feature, unreachable since #1059 and retired in #1943; its lake rail,
 * scoped-lake header and honest empty states now live inside the tree card here.
 */
interface DataLakeExplorerProps {
  /** When set (from URL param), auto-select and display this article on mount. */
  articleId?: string | null;
  /** Optional cited passage text to highlight when opening a deep-linked article. */
  articlePassage?: string | null;
  /** Which browse backend to read. Only the react-query cache key differs; a branded
   *  surface passes its own value to keep its cache separate from the main app's. */
  source?: DataLakeBrowseSource;
  /** Overrides the tree header title; defaults to the surface token. */
  rootLabel?: string;
  /** Opens the lake management panel (tree footer "Manage"). */
  onManage?: () => void;
  /** Opens the public-lake browse catalog from the lake picker. */
  onDiscover?: () => void;
  /** Overrides what Configure does for a lake. Default: open the lake page (the manager for a built-in lake). */
  onConfigureLake?: (lake: RetrievabilityLabeledDataLake) => void;
  /** Opens the Create Lake wizard (tree footer "Create" + the lake picker's create row). */
  onCreateLake?: () => void;
  /**
   * Fills the pane right of the tree. Two host arrangements exist:
   * - Main app (DataLakeChatSurface): the chat's SessionContainer, declared via `chatEmbedded`.
   * - Premium overlay: the page's own (non-chat) content, with the chat DOCKED as a sibling
   *   outside this component.
   */
  chatSlot: React.ReactNode;
  /**
   * True when `chatSlot` holds the chat's SessionContainer (main app): the View action opens the
   * file in the KnowledgeViewer split (layout `vertical`), and tree navigation closes that split.
   * When omitted (overlay), the chat lives OUTSIDE this component (docked), so the global layout
   * must never be touched - switching it would collapse the docked chat into a 0x0 branch - and
   * View falls back to the in-rail reader.
   */
  chatEmbedded?: boolean;
  /**
   * Called when a file is ATTACHED with no active session (/new, where creation is deferred to
   * the first message): must create + adopt the session and resolve its id so the file can land
   * in a real workbench. Omitted (overlay) -> a guidance toast instead. View never needs this -
   * previewing a file must not mint a session.
   *
   * Receives the file so the session can be created ALREADY HOLDING it (knowledgeIds): adoption
   * rehydrates the workbench from the session's knowledgeIds, so a file merely written into the
   * store after creation is wiped by that reset on hosts with a longer adoption path.
   */
  createSessionForFile?: (file: IFabFileDocument) => Promise<string>;
  /** Lets the embedding surface own lake-scoped session creation from source panels. */
  startChatForLake?: (dataLakeId: string) => Promise<void>;
  /**
   * Whether the chat tree header shows the close (X) that turns Data Lake mode off. Default true.
   * Hosts entered/left by navigation rather than a per-session toggle pass false.
   */
  showModeClose?: boolean;
}

/** True only for drags carrying real files (not text/image-from-page drags). */
const isFileDrag = (e: React.DragEvent) => Array.from(e.dataTransfer.types ?? []).includes('Files');

type LakeLabel = { id: string; name: string; datalakeTag: string };
type LakePrefixSource = LakeLabel & { fileTagPrefix: string };

/** Normalized prefix path ('acme:legal') -> the in-scope lake that owns it. Ambiguity is judged
 *  against EVERY accessible lake, so neither the name nor the member count is credited to the
 *  wrong one: a prefix two lakes hold is omitted, and so is a (legacy) prefix that nests another
 *  lake's, since that lake's files sit in its subtree too. */
export function buildLakePrefixLookup(
  lakes: readonly LakePrefixSource[],
  inScope: readonly LakePrefixSource[] = lakes
): Map<string, LakeLabel> {
  const byPath = new Map<string, LakeLabel | null>();
  for (const lake of lakes) {
    const key = prefixSegments(lake.fileTagPrefix).join(':');
    if (!key) continue;
    byPath.set(key, byPath.has(key) ? null : { id: lake.id, name: lake.name, datalakeTag: lake.datalakeTag });
  }
  const scopedTags = new Set(inScope.map(l => l.datalakeTag));
  const keys = [...byPath.keys()];
  const unique = new Map<string, LakeLabel>();
  byPath.forEach((lake, key) => {
    if (!lake || !scopedTags.has(lake.datalakeTag)) return;
    if (keys.some(other => other.startsWith(`${key}:`))) return;
    unique.set(key, lake);
  });
  return unique;
}

/** Stable empty fallback for seedEmptyLakeTags below, so an in-flight lake list never churns
 *  the memo it feeds (see lakesInScope). */
const EMPTY_LAKES: ManageableDataLakeConfig[] = [];

export default function DataLakeExplorer({
  articleId,
  articlePassage,
  source = 'datalakes',
  rootLabel,
  onManage,
  onDiscover,
  onConfigureLake,
  onCreateLake,
  chatSlot,
  chatEmbedded = false,
  createSessionForFile,
  startChatForLake,
  showModeClose = true,
}: DataLakeExplorerProps) {
  const { copy } = useDataLakeSurface();
  const acceptedHint = copy.dropAcceptedHint;
  const [breadcrumb, setBreadcrumb] = useState<string[]>([]);

  // External-chat hosts only: our own KnowledgeViewer is open beside the tree (View action).
  const [railViewerOpen, setRailViewerOpen] = useState(false);
  // Ref twin of railViewerOpen for the layout subscription below (a store listener would
  // otherwise close over a stale render's value).
  const railViewerOpenRef = useRef(false);
  // The layout the external host was running when the rail viewer opened, restored when the
  // viewer's Close writes `hide` (leaving `hide` in place would collapse the docked chat).
  const hostLayoutRef = useRef<DefaultLayoutType | null>(null);
  // Pending remove-from-lake confirmation.
  const [deleteTarget, setDeleteTarget] = useState<{ file: IFabFileDocument; lake: ManageableDataLakeConfig } | null>(
    null
  );

  // Attach files to the current session's workbench (#836).
  const { currentSessionId, currentSession } = useSessions();
  // Phones get one pane at a time. Main app only: an overlay host's chatSlot is its own page,
  // not the chat, so a "Back to chat" switch would be wrong there.
  const phoneSinglePane = useIsMobile() && chatEmbedded;
  const [mobilePane, setMobilePane] = useState<'tree' | 'chat'>(() => (currentSessionId ? 'chat' : 'tree'));
  // A new or switched session (Start chat, attach on /new, sidenav) is a chat the user wants to see.
  // Keyed on the id changing only, so a viewport crossing the phone breakpoint keeps the chosen pane.
  const lastSessionIdRef = useRef(currentSessionId);
  useEffect(() => {
    if (currentSessionId === lastSessionIdRef.current) return;
    lastSessionIdRef.current = currentSessionId;
    if (currentSessionId) setMobilePane('chat');
  }, [currentSessionId]);
  // The phone composer is 100vw wide (SessionBottom), so any side padding here shifts it right and
  // clips its Send button; the chat pane runs edge to edge like /new.
  const phoneChatPane = phoneSinglePane && mobilePane === 'chat';
  const setLakeScope = useSetLakeScope();
  // Lake scope chosen BEFORE there is a session to write it to: /new defers creation to the first
  // message, and useCreateDataLakeSession reads this store to create the session already scoped.
  const pendingLakeTags = usePendingLakeScope(s => s.lakeTags);
  const setPendingLakeTags = usePendingLakeScope(s => s.setLakeTags);
  const { setWorkBenchFiles } = useWorkBenchActions();
  const { addToNotebookContext } = useNotebookContextFiles();
  const activeNotebook = useActiveNotebook();
  // Primitives, not the object: useActiveNotebook returns a fresh object every render.
  const activeNotebookOnScreen = activeNotebook.onScreen;
  const activeNotebookSessionId = activeNotebook.onScreen ? activeNotebook.sessionId : null;
  // Files currently attached to the chat's prompt - drives the tree's persistent highlight, so a
  // file stays marked "already added" regardless of which action attached it (View or the menu's
  // Attach) or how far the user has since navigated the tree (#1693).
  const workBenchFiles = useWorkBenchFiles(currentSessionId);
  const attachedFileIds = useMemo(() => new Set(workBenchFiles.map(f => f.id)), [workBenchFiles]);
  const setDataLakeMode = useSetDataLakeMode();
  const openWizardForLake = useDataLakeWizardStore(s => s.openWizardForLake);
  // When the sidenav is collapsed its floating expand control overlaps the top-left, so the
  // chat tree needs extra left clearance past it (same 48px the deck top bar uses).
  const sidenavOpen = useNotebookLayout(s => s.openSideNav);
  // Guards double-clicks while createSessionForFile's POST is in flight - a second click
  // would otherwise mint a second session.
  const creatingSessionRef = useRef(false);
  // The session the attach action needs. On /new creation is deferred to the first message, so
  // hosts that can mint the grounded session do it here; the rest get guidance. Returns null
  // when there is no session to be had (already explained to the user), so callers just bail.
  const ensureSessionId = useCallback(
    async (file: IFabFileDocument): Promise<string | null> => {
      if (currentSessionId) return currentSessionId;
      if (!createSessionForFile || creatingSessionRef.current) {
        if (!createSessionForFile) {
          toast.info('Start the chat with a first message - then lake files can be added to it.');
        }
        return null;
      }
      creatingSessionRef.current = true;
      try {
        return await createSessionForFile(file);
      } catch (error) {
        console.error('Data Lake session create failed:', error);
        toast.error("Couldn't start the chat - please try again.");
        return null;
      } finally {
        creatingSessionRef.current = false;
      }
    },
    [currentSessionId, createSessionForFile]
  );

  // Returns whether the file was newly added (false = already in the workbench), so callers
  // can toast only on an actual attachment. The zustand updater runs synchronously.
  const addToWorkBench = useCallback(
    (sessionId: string, file: IFabFileDocument) => {
      let added = false;
      setWorkBenchFiles(sessionId, prev => {
        if (prev.some(f => f.id === file.id)) return prev;
        added = true;
        return [...prev, file];
      });
      return added;
    },
    [setWorkBenchFiles]
  );

  // Resolves whether the file was newly attached. An existing session must persist
  // knowledgeIds: a workbench-only add rides one send as fabFileIds, then drops out of context.
  // (The server pins a composer message attachment itself - see pinFilesToSessionKnowledge - but
  // never the workbench, which a stale tab could send.)
  // A freshly minted session was created already holding the file, so the workbench suffices.
  // Mid notebook switch (route on B, currentSessionId still A) there is no safe target yet.
  // The docked overlay chat is outside the notebook routes, so its current session is the target.
  // An explicit gesture, so project propagation keeps its default (as in FilesSection).
  const attachToSession = useCallback(
    async (file: IFabFileDocument): Promise<boolean> => {
      if (chatEmbedded && !activeNotebookOnScreen) {
        toast.info('Wait for the notebook to finish opening, then attach the file.');
        return false;
      }
      const sessionId = chatEmbedded ? activeNotebookSessionId : currentSessionId;
      // The shared writer refuses an optimistic id and an unscanned image itself.
      if (sessionId) return addToNotebookContext(sessionId, file);
      // Session creation stores knowledgeIds directly, bypassing the shared writer's scan guard.
      if (rejectUnscannedImage(file)) return false;
      const createdSessionId = await ensureSessionId(file);
      if (!createdSessionId) return false;
      return addToWorkBench(createdSessionId, file);
    },
    [
      activeNotebookOnScreen,
      activeNotebookSessionId,
      chatEmbedded,
      currentSessionId,
      addToNotebookContext,
      ensureSessionId,
      addToWorkBench,
    ]
  );

  const attachFileToChat = useCallback(
    async (file: IFabFileDocument) => {
      // A rejected add was already rolled back and surfaced by the hook.
      const added = await attachToSession(file).catch(() => false);
      if (added) toast.success(`"${file.fileName.replace(/\.[^/.]+$/, '')}" is now available to this whole notebook`);
      if (added && phoneSinglePane) setMobilePane('chat');
    },
    [attachToSession, phoneSinglePane]
  );

  // View opens the file in the KnowledgeViewer on both hosts - and ONLY that. It must not
  // mutate the chat: no workbench attach (the explicit [+] action does that) and no session
  // mint. The viewer shows the file through the transient `previewFile` slot (see
  // useSessionLayout), which also serves ?article= deep links, where there is no click.
  //
  // How the viewer gets on screen differs, and only by necessity: with the chat embedded, the
  // chat's own SessionContainer renders it once the layout is `vertical`. External-chat hosts
  // dock the chat, a mode in which SessionContainer renders NO viewer and whose layout must not
  // be touched - the host renders its chat 0x0 in any non-docked layout, and nothing on that
  // surface restores it. So we set the selected artifact WITHOUT touching `layout` and mount
  // the viewer in our own rail (with its layout-switching controls hidden, for the same reason).
  const handleViewFile = useCallback(
    (file: IFabFileDocument, citedPassage?: Parameters<typeof openFileInChatViewer>[1]) => {
      // The passage is only forwarded on the embedded branch: the rail viewer has no cited-passage slot.
      if (chatEmbedded) {
        openFileInChatViewer(file, citedPassage);
        // The embedded viewer renders inside the chat pane.
        if (phoneSinglePane) setMobilePane('chat');
      } else {
        hostLayoutRef.current = useSessionLayout.getState().layout;
        setSessionLayout({ previewFile: file, selectedArtifactId: file.id });
        railViewerOpenRef.current = true;
        setRailViewerOpen(true);
      }
    },
    [chatEmbedded, phoneSinglePane, setRailViewerOpen]
  );

  // Drives the lake picker, gates row deletes, and answers "do I have any lakes?" - the question
  // the empty state used to answer from the file scope instead, and got wrong (#1645).
  const {
    data: lakes,
    isLoading: lakesLoading,
    isError: lakesQueryError,
    refetch: refetchLakes,
  } = useGetDataLakesWithRetrievability(currentSessionId, true, 'panel');
  // A failed background refresh (the picker refetches on open) must not hide rows already cached.
  const lakesError = lakesQueryError && lakes === undefined;
  const refreshPickerReads = useRefreshLakePickerReads(currentSessionId, source, 'panel');
  const lakeFileTagPrefixes = useMemo(() => lakes?.map(l => l.fileTagPrefix) ?? [], [lakes]);
  const libraryFiles = useSetIncludeLibraryFiles(lakeFileTagPrefixes);
  const removeFile = useRemoveFileFromDataLake(deleteTarget?.lake.id ?? null);
  const currentUserId = useUser(s => s.currentUser?.id);
  const canDeleteFile = useCallback((file: IFabFileDocument) => resolveManageableLake(file, lakes) != null, [lakes]);
  const handleDeleteFile = useCallback(
    (file: IFabFileDocument) => {
      const lake = resolveManageableLake(file, lakes);
      if (lake) setDeleteTarget({ file, lake });
    },
    [lakes, setDeleteTarget]
  );

  // Drag-to-ingest: an overlay invites dropping files/folders, which then open a lake
  // picker that hands off to the append wizard. A counter ref avoids flicker as drag
  // events bubble across child nodes.
  const [isDragging, setIsDragging] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<File[] | null>(null);
  const dragDepth = useRef(0);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setIsDragging(true);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (isFileDrag(e)) e.preventDefault();
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!isFileDrag(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setIsDragging(false);
      // Prefer the items API (traverses folders); fall back to the flat files list for any
      // browser without it - mirrors the wizard's SourceSelectionStep handler.
      const files = e.dataTransfer.items?.length
        ? await readDroppedItems(e.dataTransfer.items)
        : Array.from(e.dataTransfer.files);
      if (files.length === 0) {
        toast.error('No files found in that drop.');
        return;
      }
      toast.success(`${files.length} ${files.length === 1 ? 'file' : 'files'} ${acceptedHint}`);
      setDroppedFiles(files);
    },
    [acceptedHint, setDroppedFiles]
  );

  // Phase 1: Lightweight counts for the tree (server-side aggregation, ~50 entries)
  const {
    data: tagCountsData,
    isLoading: tagCountsLoading,
    isError: tagCountsError,
  } = useGetDataLakeTagCounts(source, 'panel');

  // The SESSION owns the lake scope once one exists, so switching notebooks shows that
  // notebook's lakes rather than whatever was last browsed, and a scope set here is the same one
  // grounded retrieval reads (session.retrievalTags - see useSetLakeScope). Resolved through the
  // lake list, which drops a tag whose lake the caller can no longer reach: honouring it would
  // leave the picker claiming a scope retrieval has already filtered away.
  //
  // Read the same three ways resolveLakeMemoryScope reads it, or the picker states a scope
  // retrieval is not using. In particular the tags are honoured WITHOUT `lakeScopeExplicit`: that
  // flag only disambiguates an EMPTY array (Mongoose hydrates an unset one to []), and a non-empty
  // scope narrows retrieval just as hard whether it was ticked here, derived from an attached lake
  // file (sessionService/update.ts) or sent by an API caller (useStartChatWithLakes does exactly
  // that for a test chat). Gating the display on the flag showed every one of those as "All data
  // lakes" over a chat grounded on one.
  // The panel list leaves out lakes the session can still be bound to (an admin's org-external
  // lake, an unfollowed public lake a chat was started on). The unscoped list is fetched only when
  // a session tag is missing from the panel list, and only to name those lakes.
  const hasOffPanelSessionTag =
    !!lakes && (currentSession?.retrievalTags ?? []).some(tag => !lakes.some(l => l.datalakeTag === tag));
  const { data: allLakes } = useGetDataLakesWithRetrievability(currentSessionId, hasOffPanelSessionTag);
  const scopeLakes = useMemo(() => {
    if (!lakes || !hasOffPanelSessionTag || !allLakes) return lakes;
    const panelIds = new Set(lakes.map(l => l.id));
    const sessionTags = new Set(currentSession?.retrievalTags ?? []);
    return [...lakes, ...allLakes.filter(l => !panelIds.has(l.id) && sessionTags.has(l.datalakeTag))];
  }, [lakes, allLakes, hasOffPanelSessionTag, currentSession]);
  const sessionLakeIds = useMemo(
    () => lakeIdsForTags(scopeLakes, currentSession?.retrievalTags ?? []),
    // The whole session, not its scope fields: optional-chained field reads are deps the React
    // Compiler cannot match against what it infers, so it refuses to preserve the memo.
    [currentSession, scopeLakes]
  );
  // The remaining arm: an empty scope its owner marked deliberate means "ground on no lake", the
  // OPPOSITE of the empty selection that means "every lake". Nothing in this surface can produce
  // it - useSetLakeScope clears to `null` instead - but an API caller can, on create or update,
  // and a session in that state opens here.
  const isNoLakeScope = !!currentSession?.lakeScopeExplicit && !currentSession.retrievalTags?.length;
  const pendingLakeIds = useMemo(() => lakeIdsForTags(lakes, pendingLakeTags), [lakes, pendingLakeTags]);

  // Gated on the SESSION OBJECT, not its id: useSetLakeScope needs the cached session to write
  // and no-ops without it, so keying the displayed selection on the id alone would - in the
  // window where the id is adopted but the session has not loaded - show a scope that silently
  // failed to persist. Both sides read the same value, so they cannot disagree.
  const selectedLakeIds = currentSession ? sessionLakeIds : pendingLakeIds;
  const selectedIdSet = useMemo(() => new Set(selectedLakeIds), [selectedLakeIds]);
  const selectedLakes = useMemo(
    () => scopeLakes?.filter(l => selectedIdSet.has(l.id)) ?? [],
    [scopeLakes, selectedIdSet]
  );
  // Every per-lake affordance below (the lake's own uncategorized bucket, its header strip, its
  // Add files action) addresses ONE lake, so they are offered only when the scope names one.
  const soleSelectedLake = selectedLakes.length === 1 ? selectedLakes[0] : null;

  // A selected lake's tree comes from its own server-side count over its membership: the unscoped
  // payload is merged by prefix, and prefixes are unique only per creator, so another creator's
  // same-prefix lake cannot be filtered out of it here. The unscoped query still feeds the picker
  // counts, totals and uncategorized buckets. No keepPreviousData: it would draw the previous
  // lake's tree under the new lake's name.
  const selectedLakeIdList = useMemo(() => selectedLakes.map(l => l.id), [selectedLakes]);
  const {
    data: scopedTagCountsData,
    isLoading: scopedTagCountsLoading,
    isError: scopedTagCountsError,
  } = useGetScopedDataLakeTagCounts(source, selectedLakeIdList);
  const isLakeSelection = selectedLakes.length > 0;
  const treeCountsLoading = tagCountsLoading || (isLakeSelection && scopedTagCountsLoading);
  const treeCountsError = tagCountsError || (isLakeSelection && scopedTagCountsError);
  // scopeTagCountsToLakes stays applied over the scoped result as a belt (see its docblock).
  const scopedTagCounts = useMemo(
    () =>
      scopeTagCountsToLakes(
        (isLakeSelection ? scopedTagCountsData?.tagCounts : tagCountsData?.tagCounts) ?? [],
        selectedLakes
      ),
    [isLakeSelection, scopedTagCountsData, tagCountsData, selectedLakes]
  );

  // Distinct lake members, which unlike the tree also counts files carrying no taxonomy tag.
  // Follows the lake scope so it describes what is on screen.
  // Sums across a multi-lake scope, which overcounts a file that sits in two of them. It feeds
  // only isScopeEmpty below - a zero/non-zero test that an overcount cannot flip - and is never
  // shown, unlike the picker's trigger count, which withholds itself for exactly this reason.
  const totalArticles =
    selectedLakes.length === 0
      ? (tagCountsData?.totalLakeFileCount ?? 0)
      : selectedLakes.reduce((sum, lake) => sum + (tagCountsData?.lakeFileCounts?.[lake.datalakeTag] ?? 0), 0);

  /** Nothing to browse in the CURRENT scope. Says nothing about how many lakes exist. Computed
   *  from scopedTagCounts (pre-seed) rather than the tree below, so seeding an empty lake's row
   *  in a populated scope can never flip this - it must stay exactly the "is there really
   *  nothing here" test DataLakeTreeEmptyState's variants key off. */
  const isScopeEmpty = !treeCountsLoading && !treeCountsError && totalArticles === 0 && scopedTagCounts.length === 0;

  // Seeds a zero-count root for every lake in scope that has no tagged files yet, so a freshly
  // restored/emptied lake still gets a row instead of vanishing from a tree built purely from tag
  // counts (#3234) - withheld while isScopeEmpty, where the whole scope has nothing to browse:
  // DataLakeTreeEmptyState's CTA is the better answer there, and seeding would just swap it for a
  // bare, action-less folder naming the same lake. Seeded against the FULL accessible list in the
  // all-lakes scope (an empty selection means "every lake", not "no lakes" - see selectedLakes
  // above); narrowed to the selection itself once one is picked.
  const lakesInScope = selectedLakes.length > 0 ? selectedLakes : (lakes ?? EMPTY_LAKES);
  const seededTagCounts = useMemo(
    () => (isScopeEmpty ? scopedTagCounts : seedEmptyLakeTags(scopedTagCounts, lakesInScope)),
    [isScopeEmpty, scopedTagCounts, lakesInScope]
  );
  const tree = useMemo(() => buildTagTree(seededTagCounts), [seededTagCounts]);
  // Same prefix guard and trailing-colon strip as seedEmptyLakeTags, so a lake's path matches its
  // own root node.
  const draftLakePaths = useMemo(
    () =>
      new Set(
        lakesInScope
          .filter(lake => isDraftLake(lake) && typeof lake.fileTagPrefix === 'string')
          .map(lake => lake.fileTagPrefix.replace(/:+$/, ''))
          .filter(Boolean)
      ),
    [lakesInScope]
  );
  const lakePrefixLookup = useMemo(
    () => buildLakePrefixLookup(lakes ?? [], selectedLakes.length > 0 ? selectedLakes : (lakes ?? [])),
    [lakes, selectedLakes]
  );
  const lakeForPath = useCallback((path: string[]) => lakePrefixLookup.get(path.join(':')), [lakePrefixLookup]);

  // Derive the current leaf tag from breadcrumb + tree state. A branch node (has children) can
  // ALSO carry files tagged with its own exact path, which DataLakeTreeView renders mixed into
  // the folder list - so this must fetch whenever there's anything to show at this breadcrumb,
  // not only at a true leaf, or those own-tagged files never even reach the tree.
  const currentNodes = useMemo(() => getNodesAtPath(tree, breadcrumb), [tree, breadcrumb]);
  const currentNode = useMemo(() => getNodeAtPath(tree, breadcrumb), [tree, breadcrumb]);

  // Each lake owns its Uncategorized bucket (members with no tag under its prefix): at the root
  // when one lake is scoped, otherwise inside that lake's folder. The merged root has none, and a
  // multi-lake scope offers none. Count and files come from the per-lake figure and route.
  // A lake whose prefix is shared with another lake or nested under one resolves to no lake here, so its bucket is reached by selecting that lake in the picker.
  const isUncategorizedOpen = breadcrumb[breadcrumb.length - 1] === UNCATEGORIZED_KEY;
  const folderPath = isUncategorizedOpen ? breadcrumb.slice(0, -1) : breadcrumb;
  const bucketLake = soleSelectedLake ?? (selectedLakes.length === 0 ? lakeForPath(folderPath) : undefined) ?? null;
  const {
    data: bucketResult,
    isLoading: bucketLoading,
    isError: bucketError,
  } = useGetDataLakeUncategorizedFiles(bucketLake?.id ?? null, isUncategorizedOpen);
  // The fetched total wins while open, so the row cannot say 0 beside a listed file.
  const fetchedTotal = isUncategorizedOpen ? bucketResult?.total : undefined;
  const uncategorizedCount =
    fetchedTotal ?? (bucketLake ? tagCountsData?.uncategorizedFileCounts?.[bucketLake.datalakeTag] : undefined) ?? 0;
  const bucketBusy = isUncategorizedOpen && (bucketLoading || lakesLoading);
  const bucketFailed = isUncategorizedOpen && (bucketError || lakesError);
  const uncategorized = useMemo(
    () =>
      // Kept while OPEN even at count 0 (the last file was just categorised elsewhere): dropping
      // the prop mid-browse would strand the breadcrumb on a key the tree no longer intercepts,
      // and "No articles found" is the honest answer for a bucket you are standing in.
      bucketLake && (uncategorizedCount > 0 || isUncategorizedOpen)
        ? {
            files: isUncategorizedOpen ? (bucketResult?.data ?? []) : [],
            count: uncategorizedCount,
            depth: soleSelectedLake ? undefined : folderPath.length,
          }
        : undefined,
    [bucketLake, soleSelectedLake, folderPath.length, uncategorizedCount, isUncategorizedOpen, bucketResult]
  );

  // The bucket's key is synthetic, not a tag, so it must never become a leafTag: joining it would
  // fire an articles query for a tag no file carries and render its empty result as the bucket.
  const bucketPinnedHere = uncategorized?.depth !== undefined && uncategorized.count > 0;
  const leafTag =
    !isUncategorizedOpen &&
    breadcrumb.length > 0 &&
    ((currentNodes.length === 0 && !bucketPinnedHere) || (currentNode?.ownFileCount ?? 0) > 0)
      ? breadcrumb.join(':')
      : null;

  // Phase 2: Fetch articles only when there's a tag at this breadcrumb to filter by (paginated)
  const { data: leafArticlesResult, isLoading: leafLoading } = useGetDataLakeArticles(
    leafTag ? { tags: [leafTag], limit: 50, ...(isLakeSelection ? { lakeId: selectedLakeIdList } : {}) } : null,
    source
  );
  const leafArticles = leafTag ? (leafArticlesResult?.data ?? []) : [];
  // isLoading passed to the tree below only waits on leafLoading at a true leaf
  // (currentNodes.length === 0): a branch node's subfolder list needs no fetch at all, so
  // blocking it on the own-tagged-files fetch would blank an already-renderable folder list
  // behind a skeleton every time a mixed node is opened.

  // Deep-link: fetch the specific article by ID when the URL param is present, then open it in
  // the viewer (effect below).
  const { data: deepLinkResult } = useGetDataLakeArticles(articleId ? { id: articleId, limit: 1 } : null, source);
  const deepLinkTarget = deepLinkResult?.data?.[0] ?? null;

  // Track global layout changes so the rail viewer follows the viewer actually on screen. Only
  // relevant to external-chat hosts - railViewerOpenRef is set only from the non-embedded branch
  // of handleViewFile above, so an embedded host's layout changes always take the early return
  // here and this effect is a no-op for that host.
  //
  // The host's layout must never change while our rail viewer is up, so ANY departure closes it.
  // The viewer's own Close writes `hide` - the one write that means "close me" rather than a
  // host-driven layout change - and `hide` would collapse the docked chat, so it is answered by
  // restoring the layout captured when the viewer opened. Any other write is the host
  // rearranging itself: close the viewer and let the new value stand.
  useEffect(() => {
    return useSessionLayout.subscribe((state, prev) => {
      if (state.layout === prev.layout) return;
      if (!railViewerOpenRef.current) return;
      railViewerOpenRef.current = false;
      setRailViewerOpen(false);
      const hostLayout = hostLayoutRef.current;
      if (state.layout === 'hide' && hostLayout && hostLayout !== 'hide') {
        setSessionLayout({ layout: hostLayout });
      }
    });
  }, []);

  const openedDeepLinkRef = useRef<string | null>(null);
  useEffect(() => {
    if (deepLinkTarget && openedDeepLinkRef.current !== deepLinkTarget.id) {
      openedDeepLinkRef.current = deepLinkTarget.id;
      handleViewFile(
        deepLinkTarget,
        articlePassage && articlePassage.trim().length > 0
          ? { fileId: deepLinkTarget.id, chunkId: 'unknown', passage: articlePassage }
          : undefined
      );
    }
  }, [deepLinkTarget, handleViewFile, articlePassage]);

  // Browsing deliberately leaves the open file alone: the tree and the viewer are separate panels,
  // so browsing categories - including back out of one - must not dismiss what you are reading. The
  // viewer closes on its own Close button (see the layout subscription above). The highlight also
  // stays, so returning to the file's category still shows which one is open.
  const handleNavigate = useCallback((newBreadcrumb: string[]) => setBreadcrumb(newBreadcrumb), []);

  // Precedence lives in resolveEmptyVariant (pure + unit-tested) rather than inline here, because
  // the ORDER of its checks is the whole fix - see that module's contract.
  const emptyVariant = resolveEmptyVariant({
    lakesError,
    lakesLoading,
    lakeCount: lakes?.length ?? 0,
    manageableLakeCount: lakes?.filter(l => l.canManage).length ?? 0,
    selectedLakeCount: selectedLakes.length,
    isScopeEmpty,
  });

  const addFilesToSelectedLake = useCallback(() => {
    if (!soleSelectedLake) return;
    openWizardForLake(toWizardTargetLake(soleSelectedLake));
  }, [soleSelectedLake, openWizardForLake]);

  // Changing the lake scope invalidates the breadcrumb: it names a path in the OUTGOING scope's
  // tree, so keeping it would leave the new scope showing an empty node (and the stale leafTag
  // would fetch the outgoing scope's files).
  const handleSelectLakes = useCallback(
    (lakeIds: string[]) => {
      setBreadcrumb([]);
      const lakeTags = tagsForLakeIds(scopeLakes, lakeIds);
      // No session to write to yet (/new): park the choice where the deferred creation will pick
      // it up, so the session is born scoped rather than corrected a turn later.
      if (!currentSession) {
        setPendingLakeTags(lakeTags);
        return;
      }
      setLakeScope(lakeTags);
    },
    [currentSession, scopeLakes, setLakeScope, setPendingLakeTags]
  );

  // Richest second-level branches (top 6), exposed to a host idle pane via context so its
  // quick-dive chips can drive the tree.
  const quickDives = useMemo(
    () =>
      tree
        .flatMap(prefix =>
          prefix.children.map(child => ({
            path: [prefix.segment, child.segment],
            segment: child.segment,
            count: child.fileCount,
          }))
        )
        .sort((a, b) => b.count - a.count)
        .slice(0, 6),
    [tree]
  );

  const nav = useMemo(() => ({ navigate: handleNavigate, quickDives }), [handleNavigate, quickDives]);

  return (
    <Box
      data-testid="opti-datalake-explorer"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      sx={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%' }}
    >
      {isDragging && (
        <Box
          data-testid="opti-datalake-dropzone"
          sx={{
            position: 'absolute',
            inset: 12,
            zIndex: 10,
            borderRadius: 'lg',
            border: '2px dashed',
            borderColor: 'primary.400',
            backgroundColor: 'rgba(0,0,0,0.55)',
            backdropFilter: 'blur(2px)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 1.5,
            pointerEvents: 'none',
          }}
        >
          <CloudUploadIcon sx={{ fontSize: 56, color: 'primary.300' }} />
          <Typography level="h4" sx={{ color: 'common.white' }}>
            {copy.dropTitle}
          </Typography>
          <Typography level="body-sm" sx={{ color: 'rgba(255,255,255,0.7)' }}>
            {copy.dropHint}
          </Typography>
        </Box>
      )}

      <Box
        className="datalake-explorer-body"
        data-mobile-pane={phoneSinglePane ? mobilePane : undefined}
        sx={{
          display: 'flex',
          flexDirection: phoneSinglePane ? 'column' : 'row',
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          p: '12px',
          pl: phoneChatPane ? 0 : sidenavOpen || phoneSinglePane ? '12px' : '48px',
          // With the viewer in the centre pane, the host's splitter is immediately to our right.
          // Keeping the padding would leave a gap between the two, so the splitter reads as part
          // of the chat dock rather than the boundary between the viewer and the chat - which is
          // how the embedded host's splitter reads, sitting flush against both panes.
          pr: railViewerOpen || phoneChatPane ? 0 : '12px',
          gap: '8px',
          transition: phoneSinglePane ? 'none' : 'padding-left 0.2s ease',
        }}
      >
        {phoneSinglePane && (
          <Box sx={{ display: 'flex', px: phoneChatPane ? '12px' : 0 }}>
            {mobilePane === 'tree' ? (
              <Button
                size="sm"
                variant="plain"
                data-testid="datalake-mobile-show-chat-btn"
                onClick={() => setMobilePane('chat')}
              >
                Back to chat
              </Button>
            ) : (
              <Button
                size="sm"
                variant="plain"
                data-testid="datalake-mobile-show-tree-btn"
                onClick={() => setMobilePane('tree')}
              >
                Data Lakes
              </Button>
            )}
          </Box>
        )}
        <DataLakeChatTree
          containerSx={
            phoneSinglePane
              ? { width: '100%', minWidth: 0, flex: 1, minHeight: 0, display: mobilePane === 'tree' ? 'flex' : 'none' }
              : undefined
          }
          tree={tree}
          lakeForPath={lakeForPath}
          lakeFileCounts={tagCountsData?.lakeFileCounts}
          articles={leafArticles}
          breadcrumb={breadcrumb}
          onNavigate={handleNavigate}
          source={source}
          uncategorized={uncategorized}
          selectedFileIds={attachedFileIds}
          draftLakePaths={draftLakePaths}
          onAttachFile={attachFileToChat}
          onViewFile={handleViewFile}
          canDeleteFile={canDeleteFile}
          onDeleteFile={handleDeleteFile}
          isLoading={treeCountsLoading || (!!leafTag && leafLoading && currentNodes.length === 0) || bucketBusy}
          // A failed bucket read must not render as an empty bucket: the row the user just
          // clicked promised a count, so "No articles found" would read as "they are gone".
          isError={treeCountsError || bucketFailed}
          title={rootLabel ?? copy.rootLabel}
          onManage={onManage}
          onCreateLake={onCreateLake}
          onClose={showModeClose ? () => setDataLakeMode(false) : undefined}
          dropHint={copy.dropRestingHint}
          subHeader={
            <>
              <DataLakeLakePicker
                lakes={scopeLakes}
                isLoading={lakesLoading}
                isError={lakesError}
                onRetry={() => void refetchLakes()}
                // Derived, not the raw state: deleting or archiving the scoped lake through
                // Configure drops it from the list, and everything else here already falls back
                // to the all-lakes scope when that happens. Feeding the stale id back would leave
                // the picker claiming a scope nothing else is honouring.
                selectedLakeIds={selectedLakeIds}
                onChange={handleSelectLakes}
                noLakeScope={isNoLakeScope}
                lakeFileCounts={tagCountsData?.lakeFileCounts}
                totalFileCount={tagCountsData?.totalLakeFileCount}
                onCreate={onCreateLake}
                onDiscover={onDiscover}
                onConfigureLake={onConfigureLake}
                onOpen={refreshPickerReads}
              />
              {/* The no-lake scope shows the strip with nothing in it: that is the one state the
                  tree cannot report, since it stays browsable so the user can get back out. The
                  all-lakes scope shows it once a session exists, so its My files choice is visible. */}
              {(selectedLakes.length > 0 || isNoLakeScope || currentSession) && (
                <ActiveLakeScopeStrip
                  lakes={selectedLakes}
                  allLakes={selectedLakes.length === 0 && !isNoLakeScope}
                  onClear={() => handleSelectLakes([])}
                  // From the resolved lakes, not the raw ids, so a stale id is dropped on the way.
                  onRemove={lakeId => handleSelectLakes(selectedLakes.filter(l => l.id !== lakeId).map(l => l.id))}
                  library={
                    currentSession
                      ? {
                          included: libraryFiles.included,
                          pending: libraryFiles.isPending,
                          onToggle: libraryFiles.toggle,
                        }
                      : undefined
                  }
                />
              )}
              {soleSelectedLake && <SelectedLakeHeader lake={soleSelectedLake} onConfigureLake={onConfigureLake} />}
            </>
          }
          emptySlot={
            emptyVariant === 'no-selection' ? undefined : (
              <DataLakeTreeEmptyState
                variant={emptyVariant}
                onCreate={onCreateLake}
                onRetryLakes={() => void refetchLakes()}
                onAddFiles={soleSelectedLake?.canManage ? addFilesToSelectedLake : undefined}
                sourceLake={soleSelectedLake ?? undefined}
                startChatForLake={startChatForLake}
              />
            )
          }
        />
        {/* The tree stays put; the viewer takes the centre pane, which on an external-chat host
            is the page's own content rather than the chat (that is docked outside). The pane is
            hidden, not unmounted, so in-progress state in that subtree survives a look at a
            file and closing the viewer brings it back as it was. */}
        {railViewerOpen && <DataLakeRailViewer />}
        <Box
          data-testid="datalake-chat-pane"
          sx={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            height: '100%',
            display: railViewerOpen || (phoneSinglePane && mobilePane !== 'chat') ? 'none' : 'flex',
            flexDirection: 'column',
          }}
        >
          <DataLakeNavProvider value={nav}>{chatSlot}</DataLakeNavProvider>
        </Box>
      </Box>

      {/* Remove-from-lake confirmation for the tree's [x] action. Keeps its own test id (it
          predates the shared dialog and other tests key off it) but takes the same copy helper,
          so the two surfaces cannot drift on what they promise about post-removal reach. */}
      <Modal open={deleteTarget != null} onClose={() => setDeleteTarget(null)}>
        <ModalDialog data-testid="datalake-tree-removefile-confirm" role="alertdialog">
          <DialogTitle>Remove file from data lake?</DialogTitle>
          <DialogContent>
            {deleteTarget && (
              <RemoveFileFromLakeCopy
                isOwner={!!currentUserId && deleteTarget.file.userId === currentUserId}
                fileName={deleteTarget.file.fileName}
                lakeName={deleteTarget.lake.name}
              />
            )}
          </DialogContent>
          <DialogActions>
            <Button
              variant="solid"
              color="danger"
              data-testid="datalake-tree-removefile-confirm-btn"
              loading={removeFile.isPending}
              onClick={() =>
                deleteTarget && removeFile.mutate(deleteTarget.file.id, { onSuccess: () => setDeleteTarget(null) })
              }
            >
              Remove
            </Button>
            <Button variant="plain" color="neutral" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>

      {/* Drag-to-ingest: pick a destination lake, then the append wizard takes over.
          The wizard modal is a store-driven singleton already mounted by FileBrowser
          via ProviderBundle (live on the /opti route too), so we drive it through the
          store and must NOT mount a second instance here - that would stack a
          duplicate wizard. */}
      <DataLakeIngestPickerModal
        open={droppedFiles !== null}
        files={droppedFiles ?? []}
        onClose={() => setDroppedFiles(null)}
      />
    </Box>
  );
}
