import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import {
  type MermaidArtifact,
  type ReactArtifact,
  type HtmlArtifact,
  type SvgArtifact,
  type RechartsArtifact,
  type ChessArtifact,
  type LatticeArtifact,
  type PythonArtifact,
  QuestMasterData,
  type IFabFileDocument,
  type AttachScope,
} from '@bike4mind/common';
import type { ReactArtifactGroupRole } from '@client/app/utils/reactArtifactGroup';

export type DefaultLayoutType =
  'horizontal' | 'vertical' | 'pip' | 'noAI' | 'hide' | 'floatingChat' | 'dockRight' | 'dockBottom';

export interface CodeArtifactData {
  title: string;
  description: string;
  language: string;
  code: string;
  lineCount: number;
}

export interface ArtifactData {
  type: 'questmaster' | 'code' | 'mermaid' | 'react' | 'html' | 'svg' | 'recharts' | 'chess' | 'lattice' | 'python';
  content:
    | QuestMasterData
    | CodeArtifactData
    | string
    | MermaidArtifact
    | ReactArtifact
    | HtmlArtifact
    | SvgArtifact
    | RechartsArtifact
    | ChessArtifact
    | LatticeArtifact
    | PythonArtifact;
  mimeType: string;
  id: string;
  /**
   * React only: the artifact's place in a multi-file app, from groupReactArtifacts over its reply.
   * In memory only (see partialize): opening the card again re-derives it from the reply.
   */
  reactGroup?: ReactArtifactGroupRole;
}

/** The persisted copy of artifactData, without a React group's sibling sources. */
const persistableArtifactData = (data: ArtifactData | undefined): ArtifactData | undefined => {
  if (!data?.reactGroup) return data;
  const { reactGroup, ...rest } = data;
  return rest;
};

export interface PendingMessageFile {
  fabFile: IFabFileDocument;
  uploadProgress: number;
  // 'scanning'/'blocked' cover an uploaded image pending/failing the async content-moderation
  // scan before it's safe to serve (see fabFile.moderationStatus + isImageServeable).
  status: 'uploading' | 'complete' | 'error' | 'scanning' | 'blocked';
  /**
   * How long this attachment lives, frozen when the upload STARTED. Deliberately not
   * re-read later: the attach-scope control governs the next attachment, and re-scoping
   * a file mid-flight would make the outcome depend on invisible network timing.
   */
  scope: AttachScope;
  /**
   * The notebook this upload was made against, frozen for the same reason. The
   * moderation websocket can land after a session switch, and this store is not
   * session-keyed, so promoting against the CURRENT session would file the image under
   * whichever notebook the user happens to be looking at.
   */
  uploadSessionId: string | null;
  /** The attached file itself, previewed locally (see MessageFileThumbnails). */
  localFile?: File;
  /** The temp id minted when the upload started; survives the swap to the real FabFile id. */
  clientId?: string;
  /** Why an 'error' item failed, shown on its tile. */
  errorMessage?: string;
}

/**
 * The passage a lake citation points at, set when the chip is clicked so the reader lands on the
 * cited text rather than the top of the document (#3038).
 *
 * `passage` is the text as SERVED - trimmed, clipped, defanged - not the stored chunk, so the
 * reader is shown exactly what grounded the claim. Chip clicks set it in the store, since there is
 * no endpoint that resolves `chunkId` back to its text. Finding deep links
 * (`/data-lakes?article=&passage=`) carry the excerpt in the URL instead, so a reload of one of
 * those re-highlights. `chunkId` is carried for the curator surfaces that key on it, not used by the viewer.
 *
 * The shape itself is declared on the React-free primitive (components/Knowledge/citedPassage) and
 * re-exported here for the existing importers: the store depends on the primitive, not the reverse.
 */
import type { CitedPassage } from '@client/app/components/Knowledge/citedPassage';
export type { CitedPassage };

interface SessionLayoutControlState {
  layout: DefaultLayoutType;
  artifactData?: ArtifactData;
  // Data-lake View: a file shown in the KnowledgeViewer WITHOUT being attached to the session
  // workbench (viewing must not mutate the prompt - the explicit [+] action does that). The
  // viewer renders it as one extra tab; replaced by the next View, cleared on session switch.
  // Not persisted: a preview is a transient look, not session state.
  previewFile: IFabFileDocument | null;
  // Set alongside previewFile by a citation click; cleared wherever previewFile is. Not persisted,
  // for the same reason previewFile is not - an anchor outliving the reload that dropped the
  // document it points into would mark nothing, or worse, the wrong thing.
  citedPassage: CitedPassage | null;
  recentArtifacts: ArtifactData[]; // Collection of recently clicked artifacts
  selectedArtifactId?: string;
  // Selected version number for viewing, keyed by artifact id. Per-artifact so a version
  // chosen for artifact A never bleeds into the preview opened for artifact B in the same
  // session. Read/write via getSelectedArtifactVersion/setSelectedArtifactVersion.
  selectedArtifactVersions?: Record<string, number>;
  knowledgeViewerWidth?: number; // Width percentage for KnowledgeViewer (0-100)
  maxRecentArtifacts: number; // Maximum number of artifacts to keep in cache
  pendingMessageFiles: PendingMessageFile[]; // Files being uploaded for messages
  // Buffers `image_moderation_status` websocket events keyed by fabFileId when
  // they arrive before the upload's temp-id -> real-FabFile-id swap resolves (see
  // SessionFilePond's upload `.then`), so the composer thumbnail doesn't get stuck on
  // 'scanning' forever. Consumed (and cleared) via consumeBufferedModerationStatus once the
  // real id is known. Not persisted - a stale buffered event is meaningless across reloads.
  pendingModerationEvents: Record<
    string,
    { moderationStatus: 'clean' | 'blocked'; fileUrl?: string; fileUrlExpireAt?: Date | string }
  >;
  // Floating chat window state
  floatingChatPosition: { x: number; y: number };
  floatingChatSize: { width: number; height: number };
  floatingChatMinimized: boolean;
  floatingChatPillPosition: { x: number; y: number } | null;
  // Docked chat panel sizing (percentage)
  dockChatWidth: number; // Width % for dockRight mode (default 40)
  dockChatHeight: number; // Height % for dockBottom mode (default 40)
  // Which dock "Hide chat" sent the panel to the launcher pill from, so expanding the pill
  // puts it back there instead of leaving it floating where it never was. Written only by
  // the hide action; every other layout write clears it (see setSessionLayout), because
  // choosing a layout deliberately ends the hide episode. Not persisted - a reload starts
  // over, the same reason floatingChatMinimized is left out below.
  hiddenFromLayout?: 'dockRight' | 'dockBottom';
  // True while `layout` is still the non-hide value restored from storage on page load. The
  // transient tabs (recentArtifacts, previewFile) are not restored with it, so KnowledgeViewer
  // closes such a pane when the notebook gives it nothing to show, then clears this. Any layout
  // change clears it too (see setSessionLayout). Not persisted.
  layoutRestoredOnLoad?: boolean;
  // Optimistic first-message: holds the user's prompt while the new session is being
  // confirmed by the server. Cleared on session.created. Not persisted.
  pendingFirstMessage: string | null;
  // The client-generated tmpId used during optimistic pre-navigation. Read via
  // .getState() in session.created handler to avoid stale-ref migration bugs.
  // Not persisted.
  pendingOptimisticId: string | null;
  // Real id of the session this tab's in-flight first send created, once known (session.created
  // for a server-minted session, the create response for a client-created one). While the view is
  // still on a null/optimistic id, only frames for this session are adopted - see
  // shouldAcceptStreamFrame. Not persisted.
  pendingRealSessionId: string | null;
}

const useSessionLayout = create<SessionLayoutControlState>()(
  persist(
    _set => ({
      layout: 'hide',
      previewFile: null,
      citedPassage: null,
      knowledgeViewerWidth: 50, // Default to 50% width
      recentArtifacts: [],
      maxRecentArtifacts: 10, // Default max cache size
      pendingMessageFiles: [],
      pendingModerationEvents: {},
      pendingFirstMessage: null,
      pendingOptimisticId: null,
      pendingRealSessionId: null,
      // Floating chat window defaults - centered with reasonable size
      floatingChatPosition: { x: -1, y: -1 }, // -1 indicates "center on first use"
      floatingChatSize: { width: 450, height: 600 },
      floatingChatMinimized: false,
      floatingChatPillPosition: null,
      dockChatWidth: 40,
      dockChatHeight: 40,
    }),
    {
      name: 'layout-control',
      // Exclude recentArtifacts and pendingMessageFiles from persistence to prevent stale data
      partialize: state => ({
        layout: state.layout,
        artifactData: persistableArtifactData(state.artifactData), // Keep for backward compatibility
        selectedArtifactId: state.selectedArtifactId,
        selectedArtifactVersions: state.selectedArtifactVersions,
        knowledgeViewerWidth: state.knowledgeViewerWidth,
        maxRecentArtifacts: state.maxRecentArtifacts,
        // Floating chat window position/size persisted for cross-session memory
        floatingChatPosition: state.floatingChatPosition,
        floatingChatSize: state.floatingChatSize,
        floatingChatPillPosition: state.floatingChatPillPosition,
        // floatingChatMinimized intentionally excluded - controlled at mount time
        // to avoid hydration race where persisted false overwrites auto-minimize on mobile
        // Docked chat panel sizing persisted for cross-session memory
        dockChatWidth: state.dockChatWidth,
        dockChatHeight: state.dockChatHeight,
        // recentArtifacts, pendingMessageFiles, and pendingModerationEvents intentionally excluded
      }),
      merge: (persisted, current) => {
        const restored = (persisted ?? {}) as Partial<SessionLayoutControlState>;
        return {
          ...current,
          ...restored,
          layoutRestoredOnLoad: restored.layout !== undefined && restored.layout !== 'hide',
        };
      },
    }
  )
);

/**
 * Adds an artifact to the recent artifacts cache using LRU (Least Recently Used) strategy
 * @param artifact - The artifact to add
 * @returns Updated recentArtifacts array
 */
export const addArtifactToRecent = (artifact: ArtifactData): ArtifactData[] => {
  const state = useSessionLayout.getState();
  const { recentArtifacts, maxRecentArtifacts } = state;

  // Check if artifact already exists (by ID)
  const existingIndex = recentArtifacts.findIndex(a => a.id === artifact.id);

  if (existingIndex !== -1) {
    // Replace existing entry with the incoming artifact and move to front.
    // Using `existing` here would discard freshly-iterated content,
    // leaving the Knowledge Base viewer showing stale versions.
    const updated = [...recentArtifacts];
    updated.splice(existingIndex, 1);
    updated.unshift(artifact);
    return updated;
  }

  // Add new artifact to front
  const updated = [artifact, ...recentArtifacts];

  // Trim to maxRecentArtifacts (LRU: remove least recently used)
  if (updated.length > maxRecentArtifacts) {
    updated.splice(maxRecentArtifacts);
  }

  return updated;
};

/**
 * Drop the viewer state that belongs to the session being left: the data-lake View preview and the
 * citation anchor scoped to it.
 *
 * The anchor is checked INDEPENDENTLY of the preview - a chip click writes it synchronously
 * (CitableSources), so it can be set with no preview open and would otherwise survive into the next
 * notebook, where the same file is still reachable through the workbench and a stale anchor would
 * mark a passage nothing in that session cited. No-ops when neither is set, so a session switch in
 * the common case does not touch the store at all.
 */
export const clearSessionScopedViewerState = (): void => {
  const { previewFile, citedPassage } = useSessionLayout.getState();
  if (!previewFile && !citedPassage) return;
  setSessionLayout({ previewFile: null, citedPassage: null });
};

export const setSessionLayout = (
  newStateOrUpdater:
    Partial<SessionLayoutControlState> | ((prev: SessionLayoutControlState) => Partial<SessionLayoutControlState>)
) => {
  const currentState = useSessionLayout.getState();

  // If it's a function, call it with current state
  let newState = typeof newStateOrUpdater === 'function' ? newStateOrUpdater(currentState) : newStateOrUpdater;

  // Any layout write that does not itself set the hide marker ends the hide episode, so a
  // remembered dock can never outlive the user moving the chat somewhere else.
  if (newState.layout !== undefined && !('hiddenFromLayout' in newState)) {
    newState = { ...newState, hiddenFromLayout: undefined };
  }
  if (newState.layout !== undefined && newState.layout !== currentState.layout) {
    newState = { ...newState, layoutRestoredOnLoad: false };
  }

  // If artifactData is provided, add to recentArtifacts
  if (newState.artifactData) {
    const updatedRecent = addArtifactToRecent(newState.artifactData);

    useSessionLayout.setState({
      ...newState,
      recentArtifacts: updatedRecent,
      selectedArtifactId: newState.artifactData.id, // Auto-set for tab switching
    });
    return;
  }

  // If the new state doesn't explicitly include artifactData but has a layout change,
  // and the current state has artifactData, preserve it
  if (
    newState.layout &&
    !newState.artifactData &&
    currentState.artifactData &&
    // Only preserve if we're not explicitly hiding the panel and if layout is changed
    newState.layout !== 'hide' &&
    newState.layout !== currentState.layout
  ) {
    useSessionLayout.setState({
      ...newState,
      artifactData: currentState.artifactData,
      // A caller that names its own selection wins: falling back unconditionally would leave the
      // viewer on the old artifact's tab while a newly set previewFile sits unselected.
      selectedArtifactId: newState.selectedArtifactId ?? currentState.selectedArtifactId,
    });
  } else {
    // If artifactData is provided or we're hiding the panel, update normally
    useSessionLayout.setState(newState);
  }
};

/**
 * Writes a viewer's saved `content` into the open tab `id` (stored as `savedId` when the save
 * re-created the artifact under a new id) and makes that tab the open artifact. Starts from the tab,
 * not `artifactData`: that is only the artifact opened last, which opening another tab replaces and
 * sending a message clears while the tabs stay open. No-op when `id` has no tab.
 */
export const saveOpenArtifactContent = (id: string, content: ArtifactData['content'], savedId: string = id) => {
  const { layout, recentArtifacts } = useSessionLayout.getState();
  const tab = recentArtifacts.find(a => a.id === id);
  if (!tab) return;
  setSessionLayout({ layout, artifactData: { ...tab, content, id: savedId } });
};

/**
 * Opens a file in the chat's own KnowledgeViewer, beside the conversation, through the transient
 * `previewFile` slot - viewing never attaches the file to the notebook. For hosts whose chat embeds
 * the viewer (SessionContainer renders it once the layout is `vertical`); docked-chat hosts render
 * no viewer and must not use this.
 *
 * `citedPassage` is written only when passed, `null` included: a citation chip passes its anchor
 * (or `null` to clear a stale one), while a plain View leaves the slot alone.
 */
export const openFileInChatViewer = (file: IFabFileDocument, citedPassage?: CitedPassage | null) =>
  setSessionLayout({
    layout: 'vertical',
    previewFile: file,
    selectedArtifactId: file.id,
    ...(citedPassage !== undefined && { citedPassage }),
  });

/**
 * Returns the version selected for a specific artifact, or undefined if none was chosen
 * (in which case callers should fall back to the artifact's own latest version).
 *
 * Keyed per-artifact so the selection for one artifact never resolves for another.
 */
export const getSelectedArtifactVersion = (artifactId: string): number | undefined =>
  useSessionLayout.getState().selectedArtifactVersions?.[artifactId];

/**
 * Sets (or clears) the selected version for a specific artifact.
 * Pass `undefined` to clear the selection so the viewer reverts to the artifact's latest
 * version (e.g. when opening it fresh via "Open in preview").
 *
 * Updates are immutable and scoped to the given artifact id, leaving other artifacts'
 * selections untouched.
 */
export const setSelectedArtifactVersion = (artifactId: string, version: number | undefined) => {
  const current = useSessionLayout.getState().selectedArtifactVersions ?? {};
  const next = { ...current };
  if (version === undefined) {
    delete next[artifactId];
  } else {
    next[artifactId] = version;
  }
  useSessionLayout.setState({ selectedArtifactVersions: next });
};

/**
 * Clears recent artifacts cache
 * Call this when starting a new conversation
 */
export const clearRecentArtifacts = () => {
  useSessionLayout.setState({
    recentArtifacts: [],
    artifactData: undefined,
    selectedArtifactId: undefined,
    // Version selections are keyed by (conversation-scoped) artifact ids, so reset them
    // alongside the recent-artifacts cache to bound growth and avoid stale entries
    selectedArtifactVersions: {},
  });
};

/**
 * Updates pending message files state
 * Supports both direct array updates and updater functions for safe concurrent updates
 *
 * @param filesOrUpdater - Either a new array of pending files or an updater function
 *
 * @example
 * // Direct update
 * setPendingMessageFiles([{ fabFile, uploadProgress: 0, status: 'uploading' }]);
 *
 * @example
 * // Updater function (safer for concurrent updates)
 * setPendingMessageFiles(prev => [...prev, newFile]);
 */
export const setPendingMessageFiles = (
  filesOrUpdater: PendingMessageFile[] | ((prev: PendingMessageFile[]) => PendingMessageFile[])
) => {
  const currentState = useSessionLayout.getState();
  const currentFiles = currentState.pendingMessageFiles || [];

  const newFiles = typeof filesOrUpdater === 'function' ? filesOrUpdater(currentFiles) : filesOrUpdater;

  useSessionLayout.setState({
    pendingMessageFiles: newFiles,
  });
};

/**
 * Swaps an attached file's local copy for its edited text. The composer tile previews `localFile`,
 * not the stored file, so it would otherwise keep showing the text as first uploaded.
 */
export const replacePendingFileText = (fabFileId: string, text: string) =>
  setPendingMessageFiles(prev =>
    prev.map(item =>
      item.fabFile.id === fabFileId && item.localFile
        ? { ...item, localFile: new File([text], item.localFile.name, { type: item.localFile.type }) }
        : item
    )
  );

/**
 * Pure reducer applying an `image_moderation_status` websocket event to a
 * `pendingMessageFiles` array: finds the item whose `fabFile.id` matches `fabFileId` and
 * flips it from `'scanning'` to either `'complete'` (clean) or `'blocked'`, updating the
 * embedded `fabFile.moderationStatus` too so `GetFileIcon`'s `isImageServeable` check picks
 * it up. A `'pending'` status (or no matching item) is a no-op, returning the input array
 * unchanged.
 *
 * A held image's `fabFile.fileUrl` is nulled by the serve-gate while scanning (only a
 * PUT-signed `presignedUrl` remains, which fails a GET), so on `'clean'` the caller should
 * re-fetch the fabFile to get a fresh GET-signed view URL and pass it as `fileUrl` - this
 * merges it onto `fabFile.fileUrl` (and stamps `fileUrlExpireAt`) so `GetFileIcon` has a
 * real image to render instead of a broken/generic icon. When `fileUrl` is omitted (e.g.
 * the re-fetch failed, or the `'blocked'` case) the item's `fabFile.fileUrl` is left as-is.
 *
 * Extracted as a pure function (rather than inlined in the subscriber callback) so the
 * scan-result -> composer-thumbnail transition can be unit tested without mounting a
 * websocket connection.
 */
export const patchPendingMessageFileModerationStatus = (
  files: PendingMessageFile[],
  fabFileId: string,
  moderationStatus: 'pending' | 'clean' | 'blocked',
  fileUrl?: string,
  fileUrlExpireAt?: Date | string
): PendingMessageFile[] => {
  if (moderationStatus === 'pending') return files;

  return files.map(item => {
    if (item.fabFile.id !== fabFileId) return item;

    return {
      ...item,
      status: moderationStatus === 'clean' ? 'complete' : 'blocked',
      errorMessage: undefined,
      fabFile: {
        ...item.fabFile,
        moderationStatus,
        ...(fileUrl
          ? {
              fileUrl,
              fileUrlExpireAt: fileUrlExpireAt ? new Date(fileUrlExpireAt) : new Date(Date.now() + 3600 * 1000),
            }
          : {}),
      },
    };
  });
};

export const MODERATION_TIMEOUT_MESSAGE =
  "The safety check is taking longer than usual. We're still checking - it will attach once it clears, or you can remove it.";

/**
 * Gives up on images whose moderation scan never reported back: `'scanning'` -> `'error'`,
 * so the composer is released and the user can remove the file. Never `'complete'` - an
 * image only becomes sendable on a server-confirmed clean scan, and `'error'` is excluded
 * by `getSendableMessageFileIds`. A clean result that lands later still applies.
 */
export const markModerationScanTimedOut = (files: PendingMessageFile[], fabFileIds: string[]): PendingMessageFile[] =>
  files.map(item =>
    item.status === 'scanning' && fabFileIds.includes(item.fabFile.id)
      ? { ...item, status: 'error', errorMessage: MODERATION_TIMEOUT_MESSAGE }
      : item
  );

/**
 * True when the composer must hold the Send button disabled because a pending message file
 * is still uploading or being content-moderation-scanned. `'blocked'` is
 * intentionally excluded - a blocked file is terminal (it will never become sendable) and
 * must stay individually removable rather than permanently trapping the composer.
 *
 * Extracted as a pure predicate so the send-disable condition can be unit tested without
 * mounting SessionBottom/SessionToolbar.
 */
export const hasBlockingPendingFiles = (pendingMessageFiles: PendingMessageFile[]): boolean =>
  pendingMessageFiles.some(pf => pf.status === 'uploading' || pf.status === 'scanning');

/**
 * Splits a message's pending files into the ids that are safe to attach to the outgoing
 * message and a flag for whether any file was excluded because it's `'blocked'`.
 * `'scanning'` files are also excluded (the scan hasn't cleared yet) but don't set
 * `hadBlocked` - the send button is already held disabled for those via
 * `hasBlockingPendingFiles`, so no extra user-facing signal is needed; `'blocked'` is the
 * case a user can otherwise (correctly) dismiss and try to send past.
 *
 * Extracted as a pure function so useSendMessage's attachment-id collection can be unit
 * tested without mounting the composer.
 */
export const getSendableMessageFileIds = (
  pendingMessageFiles: PendingMessageFile[]
): { ids: string[]; hadBlocked: boolean } => {
  const ids: string[] = [];
  let hadBlocked = false;

  for (const item of pendingMessageFiles) {
    if (item.status === 'blocked') {
      hadBlocked = true;
      continue;
    }
    // 'error' covers a failed upload and a moderation scan that timed out unconfirmed.
    if (item.status === 'scanning' || item.status === 'error') continue;
    ids.push(item.fabFile.id);
  }

  return { ids, hadBlocked };
};

/**
 * Records an `image_moderation_status` websocket event for a pending message file.
 * If the file is already present in `pendingMessageFiles` under its real
 * FabFile id, the status is applied immediately via `patchPendingMessageFileModerationStatus`.
 *
 * Otherwise the event is buffered by `fabFileId` - this covers the race where the websocket
 * event arrives before the upload's temp-id -> real-id swap (see SessionFilePond), which
 * would otherwise make the patch a silent no-op and strand the item on the 'scanning'
 * placeholder forever. The buffered event is replayed via `consumeBufferedModerationStatus`
 * once the real id is known.
 */
export const recordModerationStatus = (
  fabFileId: string,
  moderationStatus: 'pending' | 'clean' | 'blocked',
  fileUrl?: string,
  fileUrlExpireAt?: Date | string
): void => {
  if (moderationStatus === 'pending') return;

  const { pendingMessageFiles, pendingModerationEvents } = useSessionLayout.getState();
  const hasKnownId = pendingMessageFiles.some(item => item.fabFile.id === fabFileId);

  if (hasKnownId) {
    useSessionLayout.setState({
      pendingMessageFiles: patchPendingMessageFileModerationStatus(
        pendingMessageFiles,
        fabFileId,
        moderationStatus,
        fileUrl,
        fileUrlExpireAt
      ),
    });
    return;
  }

  useSessionLayout.setState({
    pendingModerationEvents: {
      ...pendingModerationEvents,
      [fabFileId]: { moderationStatus, fileUrl, fileUrlExpireAt },
    },
  });
};

/**
 * Reconciles a buffered `image_moderation_status` event (see `recordModerationStatus`) once
 * a pending message file's real FabFile id is known - i.e. right after SessionFilePond swaps
 * the upload's temp id for the server-issued fabFile. Returns the buffered event (and clears
 * it from the buffer) so the caller can apply it via `patchPendingMessageFileModerationStatus`
 * instead of defaulting the item to `'scanning'`. Returns `undefined` when nothing was
 * buffered for this id (the common case - no race occurred).
 */
export const consumeBufferedModerationStatus = (
  fabFileId: string
): { moderationStatus: 'clean' | 'blocked'; fileUrl?: string; fileUrlExpireAt?: Date | string } | undefined => {
  const { pendingModerationEvents } = useSessionLayout.getState();
  const buffered = pendingModerationEvents[fabFileId];
  if (!buffered) return undefined;

  const next = { ...pendingModerationEvents };
  delete next[fabFileId];
  useSessionLayout.setState({ pendingModerationEvents: next });

  return buffered;
};

export default useSessionLayout;
