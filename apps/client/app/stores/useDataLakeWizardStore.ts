import { create } from 'zustand';
import {
  deriveTagPrefixFromLakeName,
  isCadenceAllowedForSource,
  isReservedTagPrefix,
  MAX_TAG_PREFIX_SUFFIX_ATTEMPTS,
  withTagPrefixSuffix,
} from '@bike4mind/common';
import type {
  DataLakeOrigin,
  DataLakeStatus,
  ResearchPresetId,
  ResearchScheduleCadence,
  ResearchSource,
  ResearchUnlistedSources,
  TaxonomyStatus,
} from '@bike4mind/common';
import type { CreateLakeSourceKind } from '../components/datalake/createLakeSourceKinds';
import { getLakeTopicTemplate } from '../components/datalake/lakeTopicTemplates';
import type { LakeTopicTemplateId } from '../components/datalake/lakeTopicTemplates';
import type { FolderTreeNode, WizardFile } from '../utils/folderTreeParser';
import {
  parseFilesToTree,
  getAllFiles,
  toggleFolderExclusion,
  reapplyExclusions,
  DEFAULT_EXCLUDED_PATTERNS,
} from '../utils/folderTreeParser';

// ── Types ───────────────────────────────────────────────────────────────────

export type WizardStep = 'source' | 'preview' | 'config' | 'upload';

/** The two tabs of the Data Lakes management panel: own lakes vs. the public discover catalog. */
export type ManagerTab = 'mine' | 'discover';

export interface GitHubConnectFailure {
  lakeId: string;
  message: string;
}

/**
 * Which of the two optional steps/behaviors the user opted into on the source step.
 * `preview` splices a step into the wizard; `taxonomy` no longer does - it opts the
 * batch into a background AI tag-suggestion job that runs AFTER upload completes, reviewed
 * later from the Data Lakes list rather than blocking the wizard. Both default off, so the
 * minimal create path is name + files -> config -> upload.
 */
export interface OptionalSteps {
  preview: boolean;
  taxonomy: boolean;
}

/**
 * A Google Drive folder picked during CREATE, held until the lake it will feed exists.
 *
 * The wizard has no lake id to connect to while it is still collecting, so the selection is
 * carried here and the connect fires on commit (see useCreateLakeFromDrive for the fileless
 * case, useBatchUpload for files + Drive). Keeping it in wizard state is what makes abandoning
 * the wizard leave nothing behind - nothing has been created yet. Append mode does not use it:
 * there the lake already exists, so DriveConnectAction connects immediately.
 */
export interface PendingDriveFolder {
  driveFolderId: string;
  folderName?: string;
}

export interface DataLakeFormValues {
  name: string;
  description: string;
  tagPrefix: string;
  requiredUserTag: string;
  /** Namespaced entitlement key (e.g. "product:pro") gating this lake; blank means no entitlement gate. */
  requiredEntitlement: string;
  conflictResolution: 'skip' | 'update' | 'duplicate';
  /** Admin-only: create the lake owned by the platform (private until released). */
  platformLake?: boolean;
}

/**
 * Which failure mode produced an error status, so the UI can show a message and
 * hint that actually match the cause (a config/validation problem vs a network or
 * upload problem) instead of one generic "check your Name and Tag Prefix" hint.
 */
/** `entitlement`: the account may not create this lake right now (lake cap, plan) - a retry cannot help. */
export type UploadErrorKind = 'validation' | 'network' | 'upload' | 'server' | 'entitlement' | 'unknown';

export interface UploadProgress {
  totalFiles: number;
  uploadedFiles: number;
  chunkedFiles: number;
  vectorizedFiles: number;
  failedFiles: number;
  failedFileNames: string[];
  /** Subset of failedFiles caused by chunk/vectorize (vs a browser upload failure), pushed over
   * the batch-progress WebSocket channel - lets the UI say which stage a file failed at. */
  processingFailedFiles: number;
  status: 'idle' | 'uploading' | 'complete' | 'error';
  /** Always a human-friendly, translated message - never raw zod/validator text. */
  errorMessage?: string;
  errorKind?: UploadErrorKind;
  /**
   * Outcome of the Drive-only commit's own rollback (useCreateLakeFromDrive archives the lake it
   * just created when the Drive connect is refused). 'failed' means the archive call itself failed,
   * so the lake is still live in the user's list - the Failed screen must not claim otherwise.
   * Undefined when no rollback was attempted (the upload path, or a create that never succeeded).
   */
  driveRollback?: 'archived' | 'failed';
  currentBatchId?: string;
  /**
   * Background AI-tag suggestion phase, pushed over the same batch-progress
   * WebSocket channel as chunked/vectorized. Undefined until the first message naming it
   * arrives (enqueueing happens async, right after upload - not necessarily before this
   * step renders), so the UI treats "unset" the same as "still starting up" while
   * optionalSteps.taxonomy is true.
   */
  taxonomyStatus?: TaxonomyStatus;
  /**
   * Lifecycle status of the lake this run committed into (#3222). From the create response or the
   * target lake, never assumed - absent means a fallback lake, which always serves.
   */
  lakeStatus?: DataLakeStatus;
  /** Id of that same lake, so the Complete screen can publish a draft in place. Set beside lakeStatus. */
  lakeId?: string;
}

/** What a topic create will set up, seeded from a template and editable before create. */
export interface TopicDraft {
  templateId: LakeTopicTemplateId | null;
  source: ResearchSource;
  feedUrl: string;
  query: string;
  trustedDomains: string[];
  reviewDomains: string[];
  blockedDomains: string[];
  unlistedSources: ResearchUnlistedSources;
  autoAdmitTrusted: boolean;
  cadence: ResearchScheduleCadence;
  presetId: ResearchPresetId;
  goLive: boolean;
}

export type TopicCreateStep = 'create' | 'goLive' | 'config' | 'run';

/**
 * How far a topic create got. Each id is kept as its step lands, so a retry resumes at the step
 * that failed instead of creating a second lake.
 */
export interface TopicCreateProgress {
  status: 'idle' | 'running' | 'error' | 'complete';
  lakeId?: string;
  /** The created lake's real slug; the server may have disambiguated the one asked for. */
  lakeSlug?: string;
  lakeStatus?: DataLakeStatus;
  configId?: string;
  runStarted?: boolean;
  /** Identifies the run that owns this progress; a run whose token no longer matches must not write. */
  runToken?: string;
  failedStep?: TopicCreateStep;
  errorMessage?: string;
}

// ── Defaults ────────────────────────────────────────────────────────────────

const isSuffixedTagPrefixOf = (prefix: string, base: string): boolean =>
  !!base &&
  Array.from({ length: MAX_TAG_PREFIX_SUFFIX_ATTEMPTS - 1 }, (_, i) => withTagPrefixSuffix(base, i + 1)).includes(
    prefix
  );

const DEFAULT_OPTIONAL_STEPS: OptionalSteps = {
  preview: false,
  taxonomy: false,
};

const DEFAULT_CONFIG: DataLakeFormValues = {
  name: '',
  description: '',
  tagPrefix: '',
  requiredUserTag: '',
  requiredEntitlement: '',
  conflictResolution: 'skip',
  platformLake: false,
};

const DEFAULT_TOPIC: TopicDraft = {
  templateId: null,
  source: 'search',
  feedUrl: '',
  query: '',
  trustedDomains: [],
  reviewDomains: [],
  blockedDomains: [],
  unlistedSources: 'review',
  autoAdmitTrusted: false,
  cadence: 'off',
  presetId: 'quick',
  goLive: true,
};

const DEFAULT_UPLOAD_PROGRESS: UploadProgress = {
  totalFiles: 0,
  uploadedFiles: 0,
  chunkedFiles: 0,
  vectorizedFiles: 0,
  failedFiles: 0,
  failedFileNames: [],
  processingFailedFiles: 0,
  status: 'idle',
};

/**
 * A clean create-session's worth of state (everything except isOpen). Shared by openWizard,
 * openWizardForLake, and resetWizard so opening the wizard can never inherit a prior session's
 * files or config.
 */
const freshSession = () => ({
  step: 'source' as WizardStep,
  folderTree: null,
  allFiles: [] as WizardFile[],
  excludedPatterns: [...DEFAULT_EXCLUDED_PATTERNS],
  optionalSteps: { ...DEFAULT_OPTIONAL_STEPS },
  config: { ...DEFAULT_CONFIG },
  autoDerivedTagPrefix: '',
  duplicateCheckResults: null,
  uploadProgress: { ...DEFAULT_UPLOAD_PROGRESS },
  hashingProgress: { total: 0, completed: 0, status: 'idle' as const },
  targetLake: null as WizardTargetLake | null,
  createSource: null as CreateLakeSourceKind | null,
  pendingDriveFolder: null as PendingDriveFolder | null,
  recoverableLake: null as RecoverableLake | null,
  topic: { ...DEFAULT_TOPIC },
  topicProgress: { status: 'idle' } as TopicCreateProgress,
});

// ── Store ───────────────────────────────────────────────────────────────────

/**
 * When set, the wizard runs in "append" mode: it uploads into this existing lake
 * instead of creating a new one (skips lake creation, and locks the Config fields
 * to the existing lake's values). AI tag suggestion is never offered in this mode -
 * the target lake's tag vocabulary already exists.
 */
export interface WizardTargetLake {
  id: string;
  slug: string;
  name: string;
  fileTagPrefix: string;
  requiredUserTag?: string;
  requiredEntitlement?: string;
  /**
   * The lake's org scope, `null` for a personal lake. Carried so the wizard can gate the Drive and
   * GitHub connect controls the way `SelectedLakeHeader` does (canConnectLakeConnector): an org lake needs a
   * manager, a personal lake its creator, so offering it otherwise is a button that can only ever fail.
   *
   * REQUIRED-and-nullable rather than optional, matching `isCreator` on ManageableDataLakeConfig and
   * for the same reason: an absent field would read as "personal" and silently hide the control on a
   * real org lake, with a green typecheck. Required makes a call site that forgets it a compile
   * error instead.
   */
  organizationId: string | null;
  /** Whether the caller may manage this lake. Same gate as above - the status route 404s otherwise. */
  canManage: boolean;
  /**
   * Whether the caller created this lake (ManageableDataLakeConfig.isCreator) - the personal half of
   * that gate. Creator, not effective owner (`isOwn`): personal-lake membership and the ingest's
   * admin-actor writes are anchored to `createdByUserId`, which an ownership transfer leaves unchanged.
   */
  isCreator: boolean;
  /**
   * Lake lifecycle, so appending files to a lake that is still `draft` discloses on the Complete
   * screen that the new files ground nothing yet (#3222). Optional because `DataLakeConfig.status`
   * is: a built-in fallback lake has no document and always serves.
   */
  status?: DataLakeStatus;
  /** Lets the GitHub connect control offer the switch to connector-fed before it starts. */
  origin?: DataLakeOrigin;
}

/**
 * The one projection from a fetched lake (a `useGetDataLakes` element or a `ManageableDataLakeConfig`)
 * to the wizard's narrower target. Every "Add files" entry point maps through here, so a new field on
 * `WizardTargetLake` is one edit rather than one per call site.
 *
 * Both nullable fields fail closed: an absent scope reads as personal and an absent manage status as
 * not-manageable, which is the safe side of the Drive connect gate.
 */
export const toWizardTargetLake = (lake: {
  id: string;
  slug: string;
  name: string;
  fileTagPrefix: string;
  requiredUserTag?: string;
  requiredEntitlement?: string;
  organizationId?: string | null;
  canManage?: boolean;
  isCreator: boolean;
  status?: DataLakeStatus;
  origin?: DataLakeOrigin;
}): WizardTargetLake => ({
  id: lake.id,
  slug: lake.slug,
  name: lake.name,
  fileTagPrefix: lake.fileTagPrefix,
  requiredUserTag: lake.requiredUserTag,
  requiredEntitlement: lake.requiredEntitlement,
  organizationId: lake.organizationId ?? null,
  canManage: lake.canManage ?? false,
  isCreator: lake.isCreator,
  status: lake.status,
  origin: lake.origin,
});

/**
 * The lake a create-mode `runBatchUpload` created and then archived after every file in the
 * batch failed to upload, remembered so a same-session retry with the SAME tag prefix can
 * restore and reuse it instead of hitting the prefix claim the archived lake still holds.
 * A retry submitted with a different tag prefix doesn't need this - nothing claims
 * the new prefix, so createWizardLake succeeds on its own.
 */
export interface RecoverableLake {
  id: string;
  tagPrefix: string;
  /**
   * The slug the lake was created with. A reuse keeps it, so ConfigStep shows it instead of the
   * server preview, which counts this archived lake as taken and would say "-1".
   */
  slug: string;
  /**
   * The account scope the lake was created under (undefined = personal), since the account
   * switcher stays reachable behind the wizard modal. Prefix claims are scoped per owner
   * (findCollidingPrefixLakes), so a retry from a DIFFERENT scope must not reuse this lake -
   * and doesn't need to: nothing in the new scope claims the prefix.
   */
  organizationId?: string;
  /**
   * Whether the lake was created as a platform lake. A retry that flips the checkbox must not
   * reuse it: the reused lake would silently keep the other ownership.
   */
  platformLake?: boolean;
  /**
   * Set once the unarchive has landed. The steps after it can still fail, and re-issuing an
   * unarchive against a lake already back in 'active' status is a 400 - which, not being the
   * 404 that means "really gone", would leave every later retry stuck on the same refusal.
   */
  restored?: boolean;
}

interface DataLakeWizardStore {
  // State
  isOpen: boolean;
  step: WizardStep;
  folderTree: FolderTreeNode | null;
  allFiles: WizardFile[];
  excludedPatterns: string[];
  /** Opt-ins: `preview` (a wizard step) and `taxonomy` (a post-upload background job). */
  optionalSteps: OptionalSteps;
  config: DataLakeFormValues;
  /**
   * The last prefix deriveTagPrefixFromName produced, so a rename can re-derive over it while a
   * hand-edited prefix stays untouched. Also tells useWizardIdentityPreview whether the prefix
   * is still the wizard's to change (adoptAutoTagPrefix).
   */
  autoDerivedTagPrefix: string;
  duplicateCheckResults: { duplicateCount: number; checkedAt: number } | null;
  uploadProgress: UploadProgress;
  hashingProgress: { total: number; completed: number; status: 'idle' | 'hashing' | 'done' };
  /** Non-null when appending to an existing lake (vs creating a new one). */
  targetLake: WizardTargetLake | null;
  /**
   * Which source the user picked on the create wizard's first screen, or null while the question is
   * still open. It decides the new lake's `origin` (see createLakeOrigin) and which panel the source
   * step renders. Append mode seeds `upload` because an existing lake already declares its own origin.
   */
  createSource: CreateLakeSourceKind | null;
  /** Drive folder chosen during create, connected on commit once the lake has an id. */
  pendingDriveFolder: PendingDriveFolder | null;
  /** See RecoverableLake. Non-null only after a create-mode total-upload-failure rollback. */
  recoverableLake: RecoverableLake | null;
  /** The `topic` source's research setup. Unused by every other source. */
  topic: TopicDraft;
  topicProgress: TopicCreateProgress;
  /** Drives the Data Lakes management panel (list + lifecycle), distinct from the wizard. */
  isManagerOpen: boolean;
  /** Which manager tab to show on open: the caller's own lakes, or the public discover catalog. */
  managerTab: ManagerTab;
  /**
   * Lake to preselect when the manager opens, so a per-lake action on another surface lands on
   * that lake instead of the manager root (landing on a list is the friction #1645 is about).
   * Cleared on close so re-deep-linking the SAME lake still fires the panel's sync effect.
   */
  managerLakeId: string | null;
  /**
   * Lake id the GitHub repository picker is open for, or null when closed. Opened only by the GitHub
   * callback page; read by GitHubRepositoryPickerModal, mounted once in DataLakeManagerPanel.
   */
  gitHubRepoPickerLakeId: string | null;
  /**
   * Why a lake's GitHub connect just failed or was cancelled at the callback page, shown on that lake
   * by FinishSourceConnectBanner with a way to restart. In memory only: a reload drops it.
   */
  gitHubConnectFailure: GitHubConnectFailure | null;

  // Navigation
  openWizard: () => void;
  openWizardForLake: (lake: WizardTargetLake) => void;
  closeWizard: () => void;
  openManager: (tab?: ManagerTab, lakeId?: string | null) => void;
  closeManager: () => void;
  openGitHubRepoPicker: (lakeId: string) => void;
  closeGitHubRepoPicker: () => void;
  setGitHubConnectFailure: (failure: GitHubConnectFailure | null) => void;
  setStep: (step: WizardStep) => void;

  // Source step
  setFiles: (files: File[]) => void;
  setOptionalStep: (key: keyof OptionalSteps, enabled: boolean) => void;
  setCreateSource: (source: CreateLakeSourceKind | null) => void;
  setPendingDriveFolder: (folder: PendingDriveFolder | null) => void;
  applyTopicTemplate: (id: LakeTopicTemplateId) => void;
  setTopic: (topic: Partial<TopicDraft>) => void;
  updateTopicProgress: (progress: Partial<TopicCreateProgress>) => void;

  // Preview step
  toggleFolderExclusion: (path: string) => void;
  setExcludedPatterns: (patterns: string[]) => void;

  // Tag prefix (owned by the Config step; the taxonomy step's competing home was removed)
  setTagPrefix: (prefix: string) => void;
  deriveTagPrefixFromName: () => void;
  adoptAutoTagPrefix: (prefix: string) => void;

  // Config step
  setConfig: (config: Partial<DataLakeFormValues>) => void;
  setDuplicateResults: (results: { duplicateCount: number; checkedAt: number }) => void;

  // Hashing / dedup
  updateHashingProgress: (
    progress: Partial<{ total: number; completed: number; status: 'idle' | 'hashing' | 'done' }>
  ) => void;
  setFileHash: (relativePath: string, hash: string) => void;
  markDuplicates: (duplicates: { hash: string; fileId: string }[]) => void;

  // Upload step
  updateUploadProgress: (progress: Partial<UploadProgress>) => void;
  setRecoverableLake: (lake: RecoverableLake | null) => void;

  // Reset
  resetWizard: () => void;
}

export const useDataLakeWizardStore = create<DataLakeWizardStore>((set, get) => ({
  // ── Initial State ───────────────────────────────────────────────────────
  isOpen: false,
  step: 'source',
  folderTree: null,
  allFiles: [],
  excludedPatterns: [...DEFAULT_EXCLUDED_PATTERNS],
  optionalSteps: { ...DEFAULT_OPTIONAL_STEPS },
  config: { ...DEFAULT_CONFIG },
  autoDerivedTagPrefix: '',
  duplicateCheckResults: null,
  uploadProgress: { ...DEFAULT_UPLOAD_PROGRESS },
  hashingProgress: { total: 0, completed: 0, status: 'idle' as const },
  targetLake: null,
  createSource: null,
  pendingDriveFolder: null,
  recoverableLake: null,
  topic: { ...DEFAULT_TOPIC },
  topicProgress: { status: 'idle' },
  isManagerOpen: false,
  managerTab: 'mine',
  managerLakeId: null,
  gitHubRepoPickerLakeId: null,
  gitHubConnectFailure: null,

  // ── Navigation ──────────────────────────────────────────────────────────

  openWizard: () => set({ isOpen: true, ...freshSession() }),

  // Management panel (list lakes, add files, lifecycle). Its internal "Create"
  // button calls openWizard, which stacks the wizard on top and returns here on close.
  // An optional tab lets callers deep-link straight to the public discover catalog.
  openManager: (tab: ManagerTab = 'mine', lakeId: string | null = null) =>
    set({ isManagerOpen: true, managerTab: tab, managerLakeId: lakeId }),
  // The picker is mounted inside the manager, so closing the manager closes it too; left set, it
  // would pop back up on the next, unrelated manager open.
  closeManager: () =>
    set({ isManagerOpen: false, managerLakeId: null, gitHubRepoPickerLakeId: null, gitHubConnectFailure: null }),

  openGitHubRepoPicker: lakeId => set({ gitHubRepoPickerLakeId: lakeId }),
  closeGitHubRepoPicker: () => set({ gitHubRepoPickerLakeId: null }),
  setGitHubConnectFailure: failure => set({ gitHubConnectFailure: failure }),

  // Append mode: upload into an existing lake. Preseeds config from the lake so
  // the (locked) Config step shows the right values. The source question is never asked here - the
  // lake exists, so files go straight in.
  openWizardForLake: lake =>
    set({
      isOpen: true,
      ...freshSession(),
      targetLake: lake,
      createSource: 'upload',
      config: {
        ...DEFAULT_CONFIG,
        name: lake.name,
        tagPrefix: lake.fileTagPrefix,
        requiredUserTag: lake.requiredUserTag ?? '',
        requiredEntitlement: lake.requiredEntitlement ?? '',
      },
    }),

  closeWizard: () => set({ isOpen: false }),

  setStep: step => set({ step }),

  // ── Source Step ─────────────────────────────────────────────────────────

  setFiles: files => {
    const { excludedPatterns } = get();
    const tree = parseFilesToTree(files, excludedPatterns);
    const allFiles = getAllFiles(tree);
    set({ folderTree: tree, allFiles });
  },

  setOptionalStep: (key, enabled) => set(state => ({ optionalSteps: { ...state.optionalSteps, [key]: enabled } })),

  // Going back to the cards drops whatever the abandoned source had gathered, so a lake is never
  // created with an origin from one source and content from another.
  setCreateSource: source =>
    set(state =>
      source === state.createSource
        ? state
        : {
            createSource: source,
            folderTree: null,
            allFiles: [],
            pendingDriveFolder: null,
            optionalSteps: { ...DEFAULT_OPTIONAL_STEPS },
            recoverableLake: null,
            hashingProgress: { total: 0, completed: 0, status: 'idle' },
            duplicateCheckResults: null,
            topic: { ...DEFAULT_TOPIC },
            topicProgress: { status: 'idle' },
          }
    ),

  setPendingDriveFolder: folder => set({ pendingDriveFolder: folder }),

  // A template replaces the whole research setup; the go-live choice is the user's and stays. The
  // lake name is seeded only while it is empty or still the previous template's title.
  applyTopicTemplate: id =>
    set(state => {
      const template = getLakeTopicTemplate(id);
      if (!template) return state;
      const previous = getLakeTopicTemplate(state.topic.templateId);
      const name = state.config.name.trim();
      const seedName = template.research && (!name || (previous && name === previous.title));
      const research = template.research;
      return {
        topic: {
          ...DEFAULT_TOPIC,
          goLive: state.topic.goLive,
          templateId: id,
          ...(research
            ? {
                query: research.query,
                trustedDomains: [...research.trustedDomains],
                reviewDomains: [...research.reviewDomains],
                blockedDomains: [...research.blockedDomains],
                unlistedSources: research.unlistedSources,
                cadence: research.cadence,
                presetId: research.presetId,
              }
            : {}),
        },
        ...(seedName ? { config: { ...state.config, name: template.title } } : {}),
      };
    }),

  setTopic: topic =>
    set(state => {
      const merged = { ...state.topic, ...topic };
      if (!isCadenceAllowedForSource(merged.source, merged.cadence)) merged.cadence = 'every_6_hours';
      return { topic: merged };
    }),

  updateTopicProgress: progress => set(state => ({ topicProgress: { ...state.topicProgress, ...progress } })),

  // ── Preview Step ────────────────────────────────────────────────────────

  toggleFolderExclusion: path => {
    const { folderTree, excludedPatterns } = get();
    if (!folderTree) return;
    // Patterns go in so the toggled subtree's files are re-evaluated against them: excluding
    // then re-including a folder must not resurrect the junk files inside it.
    const updated = toggleFolderExclusion(folderTree, path, excludedPatterns);
    set({ folderTree: updated, allFiles: getAllFiles(updated) });
  },

  setExcludedPatterns: patterns => {
    const { folderTree } = get();
    if (!folderTree) {
      set({ excludedPatterns: patterns });
      return;
    }
    const updated = reapplyExclusions(folderTree, patterns);
    set({ excludedPatterns: patterns, folderTree: updated, allFiles: getAllFiles(updated) });
  },

  // ── Tag Prefix ──────────────────────────────────────────────────────────

  // The Tag Prefix's single editable home is the Config step (the taxonomy step's former
  // competing one was removed - AI tag suggestion now runs post-upload and never touches the
  // prefix). Clears the auto-derive provenance marker: once the user types a prefix, it's
  // theirs, and a later rename must not silently overwrite it.
  setTagPrefix: prefix =>
    set(state => ({
      config: { ...state.config, tagPrefix: prefix },
      autoDerivedTagPrefix: '',
    })),

  /**
   * Derive the tag prefix from the lake name. Re-derives over a prefix this last produced (so
   * a rename can't leave the prefix quoting an abandoned name); a prefix the user typed by
   * hand is never touched. Called when leaving the source step (see DataLakeWizardModal).
   */
  deriveTagPrefixFromName: () =>
    set(state => {
      const current = state.config.tagPrefix.trim();
      const isOurs = !current || current === state.autoDerivedTagPrefix;
      if (!isOurs) return state;
      // Capped to the server's prefix max (see deriveTagPrefixFromLakeName) - a long name
      // used to derive a prefix the create endpoint refuses, which is the one value in this
      // form the user never chose.
      const prefix = deriveTagPrefixFromLakeName(state.config.name);
      // Same name, and the current value is the free `-N` the server picked for it (see
      // adoptAutoTagPrefix): keep it. Re-deriving would drop back to the held base, and a retry
      // would then miss the lake its failed attempt archived under that `-N` (canReuseRecoverableLake).
      if (current && isSuffixedTagPrefixOf(current, prefix)) return state;
      // A lake named "Datalake" derives the reserved membership namespace, which the server
      // rejects and Start Upload gates on - leaving the user blocked over a value they never
      // typed. Leave the field for them to fill instead of seeding one that cannot be used.
      // (A name with no alphanumerics derives '' rather than a bare ':', so it falls through
      // and clears the field - which is the same "nothing to offer" outcome, reached by the
      // path that also drops a prefix left over from a previous name.)
      if (isReservedTagPrefix(prefix)) return state;
      return {
        autoDerivedTagPrefix: prefix,
        config: { ...state.config, tagPrefix: prefix },
      };
    }),

  /**
   * Take the server's free prefix (useWizardIdentityPreview) in place of an auto-derived one the
   * preview found held, keeping it marked auto-derived so a rename still re-derives. A no-op once
   * the user has typed a prefix, which also covers a keystroke landing while the preview was in
   * flight.
   */
  adoptAutoTagPrefix: prefix =>
    set(state =>
      state.autoDerivedTagPrefix && state.config.tagPrefix === state.autoDerivedTagPrefix
        ? { autoDerivedTagPrefix: prefix, config: { ...state.config, tagPrefix: prefix } }
        : state
    ),

  // ── Config Step ─────────────────────────────────────────────────────────

  setConfig: config => set(state => ({ config: { ...state.config, ...config } })),

  setDuplicateResults: results => set({ duplicateCheckResults: results }),

  // ── Hashing / Dedup ───────────────────────────────────────────────────

  updateHashingProgress: progress =>
    set(state => ({
      hashingProgress: { ...state.hashingProgress, ...progress },
    })),

  setFileHash: (relativePath, hash) =>
    set(state => ({
      allFiles: state.allFiles.map(f => (f.relativePath === relativePath ? { ...f, contentHash: hash } : f)),
    })),

  markDuplicates: duplicates =>
    set(state => {
      const hashToFileId = new Map(duplicates.map(d => [d.hash, d.fileId]));
      return {
        allFiles: state.allFiles.map(f => {
          if (f.contentHash && hashToFileId.has(f.contentHash)) {
            return { ...f, isDuplicate: true, existingFileId: hashToFileId.get(f.contentHash) };
          }
          return f;
        }),
        duplicateCheckResults: {
          duplicateCount: duplicates.length,
          checkedAt: Date.now(),
        },
      };
    }),

  // ── Upload Step ─────────────────────────────────────────────────────────

  updateUploadProgress: progress =>
    set(state => ({
      uploadProgress: { ...state.uploadProgress, ...progress },
    })),

  setRecoverableLake: lake => set({ recoverableLake: lake }),

  // ── Reset ───────────────────────────────────────────────────────────────

  resetWizard: () => set({ isOpen: false, ...freshSession() }),
}));
