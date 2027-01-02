import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  FormControl,
  FormHelperText,
  FormLabel,
  IconButton,
  Input,
  Modal,
  ModalClose,
  ModalDialog,
  Option,
  Radio,
  RadioGroup,
  Select,
  Stack,
  Switch,
  Tooltip,
  type ColorPaletteProp,
  Typography,
} from '@mui/joy';
import { useTheme } from '@mui/joy/styles';
import PublicIcon from '@mui/icons-material/Public';
import LinkIcon from '@mui/icons-material/Link';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline';
import TravelExploreIcon from '@mui/icons-material/TravelExplore';
import VerifiedOutlinedIcon from '@mui/icons-material/VerifiedOutlined';
import SmartToyOutlinedIcon from '@mui/icons-material/SmartToyOutlined';
import { isAxiosError } from 'axios';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type {
  CommentPolicy,
  ExploreAudience,
  PublishedAs,
  PublishResult,
  PublishScopeTier,
  PublishVisibility,
} from '@bike4mind/common';
import { ELISION_PUBLISH_TITLE } from '@bike4mind/common';
import { registrableDomain } from '@bike4mind/utils/registrableDomain';
import { getValidationViolationsMessage } from '@client/app/utils/error';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useTeamPublishTarget } from '@client/app/hooks/useTeamPublishTarget';
import { useOfficialPostLookup, type ResolveOfficialPost } from '@client/app/hooks/useOfficialPostLookup';
import { officialFeedPath } from '@client/app/utils/officialFeedPath';
import { useOfficialPublisherOrg, type OfficialPublisherOrg } from '@client/app/hooks/useOfficialPublisherOrg';
import { TeamOrganizationPicker } from './TeamOrganizationPicker';
import { PublishAsPicker, type PublishAsChoice } from './PublishAsPicker';
import { MakeOfficialPost } from './MakeOfficialPost';
import { ShareActions } from './ShareActions';
import { EmbedAllowlistEditor } from './EmbedAllowlistEditor';
import { ExploreListingToggle, EXPLORE_LISTING_COPY } from './ExploreListingToggle';
import { ClearGateConfirmModal, StoredGateNote, STORED_GATE_CLEARED_MESSAGE } from './StoredGateClear';
import { getPublishAccess, LIGHT_WARNING_TEXT, PUBLISH_ACCESS_META, type PublishAccess } from './PublishAccessBadge';
import {
  toShareUrl,
  toShareTokenUrl,
  createOrGetShareToken,
  deletePublishedArtifact,
  regenerateShareToken,
  revokeShareToken,
  updatePublishedVisibility,
  isNotOrgPublisherError,
  isNotOrganizationMemberError,
  updatePublishedCommentPolicy,
  updatePublishedDiscoverable,
  updatePublishedListedForTeam,
  updatePublishedListedInExplore,
  updatePublishedAccessGate,
  setAgentUpdatePermission,
  getPublishedManageState,
  getShareTokenState,
  isRevokeOrphanGateRefusal,
  type PublishAccessGateInput,
  type ShareLink,
  type LivePublication,
  type PublishMode,
  type ArtifactPublishOpts,
} from '@client/app/utils/publishApi';

export interface PublishShareModalProps {
  open: boolean;
  onClose: () => void;
  /**
   * Performs the publish with the chosen visibility (and update-vs-new mode + slug to
   * reuse when a prior publication is found). Called ONLY when the user confirms - so
   * opening/closing the dialog never publishes anything.
   */
  publish: ((visibility: PublishVisibility, opts?: ArtifactPublishOpts) => Promise<PublishResult>) | null;
  /** Title used for the share text. */
  title: string;
  /** Optional markdown body, enabling the "Copy Markdown" action. */
  markdown?: string;
  /** Pre-selected visibility before the user confirms (default 'public'). */
  defaultVisibility?: PublishVisibility;
  /**
   * Optional async lookup run when the dialog opens to detect a prior publication of this
   * artifact. When it resolves to one, the dialog offers "update existing publication"
   * (lands a new version) vs "publish as new" (a separate page). Runs only after
   * open, so it never publishes anything.
   */
  resolveExisting?: () => Promise<{
    title: string;
    versionsCount?: number;
    slug: string;
    // Current exposure of the prior publication. Carried into an "update" so the default
    // one-click re-publish can't silently widen visibility or re-enable comments.
    visibility: PublishVisibility;
    tier?: PublishScopeTier;
    commentPolicy?: CommentPolicy;
    /** Whether the prior publication opted into search-engine indexing. */
    discoverable?: boolean;
    /** Seeds the "Show in Explore" switch; `ownerId` decides whether this user may turn it on. */
    listedInExplore?: boolean;
    /** Seeds the same switch on a page published to a team. */
    listedForTeam?: boolean;
    exploreAudience?: ExploreAudience;
    ownerId?: string;
    /** Set when the page became an official post of the organization in `scopeId`. */
    publishedAs?: PublishedAs | null;
    scopeId?: string;
  } | null>;
  /**
   * Optional lookup, run on open, for a source that has at most one publication (a chat reply).
   * When it resolves to one, the dialog opens straight onto that live page - its link and its
   * current visibility, gate and comment state - so a Private pick changes the link the owner
   * already handed out. Without it a reopened reply showed a blank "nothing is published" form.
   */
  resolvePublished?: () => Promise<LivePublication | null>;
  /**
   * Finds the organization's existing post of the same source. Publishing as the organization again updates that
   * post, so its comment and search settings seed the form, and publishing waits for the answer.
   */
  resolveOfficialPost?: ResolveOfficialPost;
  /**
   * Set when the content looks abbreviated/non-functional (see `detectElidedContent`). Shown
   * as a warning that must be acknowledged before the publish button enables. A published
   * link is the point of no return - it can reach a teammate or client before anyone
   * notices the artifact's controls are inert. Heuristic, hence acknowledge-and-proceed
   * rather than a hard block.
   */
  incompleteWarning?: string;
  /** The content being published, for its organization and that organization's sharing policy. */
  policySource?: { artifactId?: string; sessionId?: string };
}

const SHARE_EXPIRY_DAYS = { none: null, '1d': 1, '7d': 7, '30d': 30 } as const;
type ShareExpiryChoice = keyof typeof SHARE_EXPIRY_DAYS;
const SHARE_EXPIRY_LABELS: Record<ShareExpiryChoice, string> = {
  none: 'Never expires',
  '1d': 'Expires in 1 day',
  '7d': 'Expires in 7 days',
  '30d': 'Expires in 30 days',
};

/** Computed at click time so the chosen lifetime starts when the link is made. */
function shareExpiryIso(choice: ShareExpiryChoice): string | undefined {
  const days = SHARE_EXPIRY_DAYS[choice];
  return days === null ? undefined : new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

type MintedLink = { shareToken: string; shareLinks: ShareLink[]; id: string };
const mintedExpiry = (minted: MintedLink) => minted.shareLinks?.find(l => l.id === minted.id)?.expiresAt ?? null;
const newestExpiry = (links: ShareLink[] | undefined) => links?.[links.length - 1]?.expiresAt ?? null;
const accessLabel = (v: string) => (PUBLISH_ACCESS_META[v as PublishAccess]?.label ?? v).toLowerCase();

type VisibilityOption = { value: PublishVisibility; label: string; hint: string; disabled?: boolean };

const PUBLIC_OPTION: VisibilityOption = {
  value: 'public',
  label: 'Anyone with the link',
  hint: 'Anyone you send the link to can view it',
};
// Non-public hints name private links, as the access badge does: the share-token section below offers
// one at these visibilities, and it opens for anyone it is sent to.
const PRIVATE_OPTION: VisibilityOption = {
  value: 'private',
  label: 'Private',
  hint: PUBLISH_ACCESS_META.private.description,
};
const TEAM_FALLBACK_OPTION: VisibilityOption = {
  value: 'organization',
  label: 'Team',
  hint: PUBLISH_ACCESS_META.organization.description,
};
/** Appended to the Team hint ("Members of Acme"). Must stay in sync with the non-public
 *  descriptions in PUBLISH_ACCESS_META. */
const PRIVATE_LINK_REACH = ', and anyone you send a private link to';

const teamHint = (organizationName = 'the organization you choose') =>
  `Members of ${organizationName}${PRIVATE_LINK_REACH}`;
const TEAM_LOAD_FAILED_HINT = 'Could not load your organizations. Close this and try again.';
const TEAM_NOT_MEMBER_HINT = 'You are not a member of the organization this belongs to.';

/** Client-side mirror of the server's registrable-domain check (server is authoritative). */
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

type GateKind = 'none' | 'passphrase' | 'domain';

type GateOption = {
  value: GateKind;
  label: string;
  hint: string;
  /** The access state this choice produces on a public page, as the access badge names it. */
  access: PublishAccess;
};

const GATE_OPTIONS: GateOption[] = [
  {
    value: 'none',
    label: 'No passphrase needed',
    hint: 'Viewers just open the link',
    access: 'public',
  },
  {
    value: 'passphrase',
    label: 'Passphrase required',
    hint: 'Viewers enter a passphrase you share with them',
    access: 'passphrase',
  },
  {
    value: 'domain',
    label: 'Specific email domains',
    hint: 'Viewers sign in with a verified work email you allow',
    access: 'domain',
  },
];

type StoredGate = Exclude<GateKind, 'none'>;
type StoredAccess = { status: 'unknown' } | { status: 'known'; gate: StoredGate | null };

/** Who a private link (/a/<token>) opens for when a gate is stored. The server enforces the gate on
 *  those links at every visibility (checkShareGrant), so "without signing in" would be false. */
const GATED_LINK_WHO: Record<StoredGate, string> = {
  passphrase: 'who also has the passphrase',
  domain: 'who signs in with a verified email from an allowed domain',
};
/** GATED_LINK_WHO for a plural subject ("viewers who ..."). */
const GATED_VIEWERS_WHO: Record<StoredGate, string> = {
  passphrase: 'who also have the passphrase',
  domain: 'who sign in with a verified email from an allowed domain',
};

/** The sentence a shared non-public option's hint adds about its private links, or null when there is
 *  nothing to add. The hints carry no closing period, so the caller ends that sentence first. */
function privateLinkHintNote(storedGate: StoredGate | null | undefined): string | null {
  if (storedGate === null) return null;
  if (storedGate === undefined) return 'Private-link access depends on its access settings.';
  return `Private links open only for viewers ${GATED_VIEWERS_WHO[storedGate]}.`;
}

/** The PublishAccessBadge chip's text color, including its light-mode warning shade. */
const softTextColor = (color: ColorPaletteProp, mode: 'light' | 'dark') =>
  color === 'warning' && mode === 'light' ? LIGHT_WARNING_TEXT : `${color}.softColor`;

/** The PublishAccessBadge chip without its word: same icon and soft tones. The option title beside it
 *  already says who can open the page. */
function AccessIcon({ access, 'data-testid': testId }: { access: PublishAccess; 'data-testid': string }) {
  const mode = useTheme().palette.mode;
  const { color, Icon } = PUBLISH_ACCESS_META[access];
  return (
    <Box
      component="span"
      sx={theme => ({
        display: 'inline-flex',
        flexShrink: 0,
        p: 0.5,
        borderRadius: 'sm',
        bgcolor: `${color}.softBg`,
        color: softTextColor(color, mode),
        // Joy icons read their color and size from these, not from the inherited color.
        '--Icon-color': 'currentColor',
        '--Icon-fontSize': theme.vars.fontSize.xl,
      })}
      data-testid={testId}
      data-access={access}
    >
      <Icon />
    </Box>
  );
}

/** Exposure note in the access badge's treatment for `access` (icon and soft tones), so a line that
 *  says who can open a link reads the same here as that badge in Live Artifacts. */
function AccessNote({
  access,
  children,
  'data-testid': testId,
}: {
  access: PublishAccess;
  children: React.ReactNode;
  'data-testid': string;
}) {
  const mode = useTheme().palette.mode;
  const { color, Icon } = PUBLISH_ACCESS_META[access];
  return (
    <Typography
      level="body-xs"
      variant="soft"
      color={color}
      startDecorator={<Icon sx={{ fontSize: 14, mt: '1px' }} />}
      sx={{
        mt: 0.75,
        mx: 0,
        p: 0.75,
        borderRadius: 'sm',
        alignItems: 'flex-start',
        color: softTextColor(color, mode),
      }}
      data-testid={testId}
      data-access={access}
    >
      {children}
    </Typography>
  );
}

/** Parse the domains textarea; null when any entry is invalid. Mirrors the server:
 *  entries are validated as real registrable domains (rejecting bare suffixes like
 *  co.uk / github.io) but kept AS ENTERED - matching is exact-or-subdomain, so a
 *  subdomain entry is never widened to its parent. */
function parseDomains(text: string): string[] | null {
  const items = [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map(d => d.trim().toLowerCase())
        .filter(Boolean)
    ),
  ];
  if (items.length === 0 || items.length > 20) return null;
  if (!items.every(d => DOMAIN_RE.test(d))) return null;
  if (items.some(d => registrableDomain(d, { allowPrivateDomains: true }) === null)) return null;
  return items;
}

type PublishPolicy = {
  publicLinkBlockedReason: string | null;
  contentOrganizationId?: string | null;
  failed?: boolean;
};

/** What the content, or an organization a page would be published to, allows. Null when the server has none. */
async function readPublishPolicy(params: {
  artifactId?: string;
  sessionId?: string;
  organizationId?: string;
}): Promise<PublishPolicy | null> {
  try {
    const { data } = await api.get<PublishPolicy>('/api/publish/policy', { params });
    return data;
  } catch (err) {
    if (isAxiosError(err) && err.response?.status === 404) return null;
    return { publicLinkBlockedReason: null, failed: true };
  }
}

function errorMessage(err: unknown): string {
  const violations = getValidationViolationsMessage(err);
  if (violations) return violations;
  if (isAxiosError(err)) return (err.response?.data as { error?: string })?.error || err.message || 'Failed to publish';
  return err instanceof Error ? err.message : 'Failed to publish';
}

function officialErrorMessage(err: unknown, organizationName: string): string {
  if (isNotOrgPublisherError(err)) return `You can no longer publish as ${organizationName}. Ask the team owner.`;
  if (isAxiosError(err)) {
    // A refusal says what to fix (content rules, limits, policy); anything else is worth another try.
    if (err.response && err.response.status < 500) return errorMessage(err);
  }
  return `Couldn't publish as ${organizationName}. Try again.`;
}

/** Stands in for a switch whose stored value could not be read. */
function RecheckSetting({
  setting,
  disabled,
  onRecheck,
}: {
  setting: 'comments' | 'listing';
  disabled: boolean;
  onRecheck: () => Promise<void>;
}) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0 }}>
      <Typography level="body-xs" color="warning" data-testid={`publish-share-${setting}-unknown`}>
        Unknown
      </Typography>
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        disabled={disabled}
        aria-label={setting === 'comments' ? 'Check the comments setting again' : 'Check the search setting again'}
        data-testid={`publish-share-${setting}-recheck`}
        onClick={() => void onRecheck()}
      >
        Check again
      </Button>
    </Box>
  );
}

/**
 * Consent-first publish-and-share dialog. Phase 1 ("choose"): pick visibility and
 * confirm - nothing is published until the user clicks "Create share link", so
 * opening/closing exposes nothing. Phase 2 ("shared"): show the URL + social bar,
 * with the same visibility control now updating the live item.
 */
export function PublishShareModal({
  open,
  onClose,
  publish,
  title,
  markdown,
  defaultVisibility = 'public',
  resolveExisting,
  resolvePublished,
  resolveOfficialPost,
  incompleteWarning,
  policySource,
}: PublishShareModalProps) {
  const [visibility, setVisibility] = useState<PublishVisibility>(defaultVisibility);
  const [commentsOn, setCommentsOn] = useState(true);
  // Search-engine opt-IN, off by default. Publishing publicly must never imply
  // "list this in Google" - that has to be a deliberate click.
  const [discoverableOn, setDiscoverableOn] = useState(false);
  const [exploreOn, setExploreOn] = useState(false);
  const [exploreAudience, setExploreAudience] = useState<ExploreAudience>('members');
  // A Team page has its own listing. Null until it is chosen or stored: the server's default then applies.
  const [teamChoice, setTeamChoice] = useState<boolean | null>(null);
  // Set once the owner flips the switch while it is enabled; an untouched stored listing survives a round trip through an ineligible choice.
  const exploreTouched = useRef(false);
  // Null until the record says otherwise: a page published from this dialog belongs to the caller.
  const [pageOwnerId, setPageOwnerId] = useState<string | null>(null);
  const currentUserId = useUser(s => s.currentUser?.id);
  const publisherOrg = useOfficialPublisherOrg(open);
  const [publishAs, setPublishAs] = useState<PublishAsChoice>('user');
  const { lookup: officialPost, retry: retryOfficialPost } = useOfficialPostLookup(
    open,
    publisherOrg?.id,
    resolveOfficialPost
  );
  // Only what the user changed while publishing as the organization, so it never leaks into a personal page.
  const [officialChoice, setOfficialChoice] = useState<{ comments?: boolean; listing?: boolean }>({});
  // Settings whose stored value could not be read after a failed save: shown as unknown, never guessed.
  const [unknownSettings, setUnknownSettings] = useState({ comments: false, listing: false });
  // The organization the page on screen was just published as.
  const [publishedAsOrg, setPublishedAsOrg] = useState<OfficialPublisherOrg | null>(null);
  // Standing permission for agent updates, as stored: pinned to the visibility it was granted at.
  const [agentGrant, setAgentGrant] = useState<{ visibility: string } | null>(null);
  const [result, setResult] = useState<PublishResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  // Null until the content lookup settles.
  const [contentPolicy, setContentPolicy] = useState<PublishPolicy | null>(null);
  useEffect(() => {
    if (!open || !policySource) return;
    let active = true;
    // The publish endpoint rechecks public links, so a failed lookup leaves them on and only holds back Team.
    void readPublishPolicy(policySource).then(policy => {
      if (active) setContentPolicy(policy ?? { publicLinkBlockedReason: null });
    });
    return () => {
      active = false;
      setContentPolicy(null);
    };
  }, [open, policySource]);
  const contentLinkBlockedReason = contentPolicy?.publicLinkBlockedReason ?? null;
  useEffect(() => {
    if (contentLinkBlockedReason) setVisibility(current => (current === 'public' ? 'private' : current));
  }, [contentLinkBlockedReason]);
  // A prior publication of this artifact, resolved asynchronously after the dialog opens.
  // Its presence reveals the "update existing vs publish as new" choice. We keep the
  // prior commentPolicy so an update can RE-ASSERT it exactly rather than collapsing the binary
  // toggle back to 'open' - see handleCreate.
  const [existing, setExisting] = useState<{
    title: string;
    versionsCount: number;
    slug: string;
    commentPolicy?: CommentPolicy;
    discoverable?: boolean;
    listedInExplore?: boolean;
    /** The stored team listing; undefined when the prior publication is not a Team page. */
    teamListed?: boolean;
    /** The organization the prior publication lives in; undefined for a personal page. */
    pageOrgId?: string;
    exploreAudience?: ExploreAudience;
    ownerId?: string;
  } | null>(null);
  const [mode, setMode] = useState<PublishMode>('new');
  const team = useTeamPublishTarget({
    open,
    pageOrgId:
      result?.tier === 'organization' ? result.scopeId : !result && mode === 'update' ? existing?.pageOrgId : undefined,
    contentOrgId: contentPolicy?.contentOrganizationId,
    contentPending: !!policySource && !contentPolicy,
    contentFailed: contentPolicy?.failed,
  });
  // A Team page follows its organization's sharing policy as well as the content's.
  const policyOrgId = result
    ? result.tier === 'organization'
      ? result.scopeId
      : undefined
    : visibility === 'organization'
      ? team.organization?.id
      : undefined;
  const [teamLinkBlockedReason, setTeamLinkBlockedReason] = useState<string | null>(null);
  useEffect(() => {
    if (!open || !policyOrgId) return;
    let active = true;
    void readPublishPolicy({ organizationId: policyOrgId }).then(policy => {
      if (active) setTeamLinkBlockedReason(policy?.publicLinkBlockedReason ?? null);
    });
    return () => {
      active = false;
      setTeamLinkBlockedReason(null);
    };
  }, [open, policyOrgId]);
  // Before publishing, only the content's policy rules out Public: that would make a personal page.
  const publicLinkBlockedReason = contentLinkBlockedReason ?? (result ? teamLinkBlockedReason : null);
  const linkBlockedNotice = contentLinkBlockedReason ?? teamLinkBlockedReason;
  // The organization a found page became an official post of. It need not be the selected team.
  const [convertedOrgId, setConvertedOrgId] = useState<string | null>(null);
  // Converting removes the button that opened its dialog, so focus moves to the title, which names the result.
  const titleRef = useRef<HTMLDivElement>(null);
  const focusTitleAfterConvert = useRef(false);
  useEffect(() => {
    if (!focusTitleAfterConvert.current) return;
    focusTitleAfterConvert.current = false;
    titleRef.current?.focus();
  }, [publishedAsOrg]);
  const knownConvertedOrg = useOfficialPublisherOrg(open && !!convertedOrgId, convertedOrgId);
  const convertedOrg = useMemo<OfficialPublisherOrg | null>(
    () => (convertedOrgId ? (knownConvertedOrg ?? { id: convertedOrgId, name: 'your organization' }) : null),
    [convertedOrgId, knownConvertedOrg]
  );
  const lookedUpPost = officialPost.status === 'ready' ? officialPost.post : null;
  const storedPost =
    convertedOrg && existing
      ? { commentPolicy: existing.commentPolicy ?? 'none', discoverable: !!existing.discoverable }
      : lookedUpPost;
  const officialCommentsOn = officialChoice.comments ?? (storedPost ? storedPost.commentPolicy !== 'none' : commentsOn);
  // A new official post starts listed in search, a personal page never does.
  const officialDiscoverableOn = officialChoice.listing ?? (storedPost ? storedPost.discoverable : true);
  // The opt-in no-sign-in (`/a/<token>`) share link, minted lazily only when the owner asks.
  const [shareToken, setShareToken] = useState<string | null>(null);
  const [shareExpiresAt, setShareExpiresAt] = useState<string | null>(null);
  // Expiry for the next link minted or regenerated; the current link's own expiry is shareExpiresAt.
  const [shareExpiry, setShareExpiry] = useState<ShareExpiryChoice>('none');
  const [shareBusy, setShareBusy] = useState(false);
  // Access gate on top of Public (issue #383). `gateTouched` distinguishes "left at
  // defaults" from an explicit choice, so an update-publish never clobbers an existing
  // gate the user didn't interact with.
  const [gateKind, setGateKind] = useState<GateKind>('none');
  const [gatePassphrase, setGatePassphrase] = useState('');
  const [gateDomainsText, setGateDomainsText] = useState('');
  const [gateTouched, setGateTouched] = useState(false);
  // The gate live on the published item, seeded from the record. Drives whether the embed editor is
  // offered (embedding is open-public only) and what the private-link note promises.
  const [storedAccess, setStoredAccess] = useState<StoredAccess>({ status: 'unknown' });
  const storedGate = storedAccess.status === 'known' ? storedAccess.gate : undefined;
  // A read started before a successful local gate write must not replace that newer state.
  const gateRevision = useRef(0);
  const setStoredGate = useCallback((gate: StoredGate | null) => {
    gateRevision.current += 1;
    setStoredAccess({ status: 'known', gate });
  }, []);
  const queryClient = useQueryClient();
  const [confirmingClear, setConfirmingClear] = useState(false);
  const revokeButtonRef = useRef<HTMLButtonElement>(null);
  // Set by a successful clear: the Clear button is gone by then, so focus moves on to Revoke, the
  // action the owner was after.
  const focusRevokeAfterClear = useRef(false);
  // Counts the owner's agent-updates switch flips, so a server read that a flip overtook cannot undo it.
  const agentToggles = useRef(0);
  const agentViewRevision = useRef(0);
  useLayoutEffect(() => {
    agentViewRevision.current += 1;
  }, [open, result?.publicId]);
  // Explicit acknowledgement of `incompleteWarning`; gates the publish button.
  const [incompleteAck, setIncompleteAck] = useState(false);
  // `resolvePublished` is in flight: hold the create button so a click can't race the lookup.
  const [resolving, setResolving] = useState(false);
  // The dialog opened onto a publication that already existed (see `resolvePublished`).
  const [reopened, setReopened] = useState(false);

  // Reset to the choose phase each time the dialog is opened fresh.
  useEffect(() => {
    if (open) {
      setResult(null);
      setPolicyError(null);
      setVisibility(defaultVisibility);
      setCommentsOn(true);
      setDiscoverableOn(false);
      setExploreOn(false);
      setTeamChoice(null);
      exploreTouched.current = false;
      setPageOwnerId(null);
      setAgentGrant(null);
      agentToggles.current = 0;
      setBusy(false);
      setExisting(null);
      setMode('new');
      setShareToken(null);
      setShareExpiresAt(null);
      setShareExpiry('none');
      setShareBusy(false);
      setGateKind('none');
      setGatePassphrase('');
      setGateDomainsText('');
      setGateTouched(false);
      gateRevision.current += 1;
      setStoredAccess({ status: 'unknown' });
      setConfirmingClear(false);
      setIncompleteAck(false);
      setReopened(false);
      setPublishAs('user');
      setOfficialChoice({});
      setUnknownSettings({ comments: false, listing: false });
      setPublishedAsOrg(null);
      setConvertedOrgId(null);
    }
  }, [open, defaultVisibility]);

  // Seed whether a gate is live once we have a published item (the embed editor
  // seeds its own origin list).
  useEffect(() => {
    if (!open || !result?.publicId) return;
    let active = true;
    const revision = gateRevision.current;
    void getPublishedManageState(result.publicId)
      .then(state => {
        if (!active || revision !== gateRevision.current) return;
        setStoredAccess({ status: 'known', gate: state.accessGate?.kind ?? null });
        setPageOwnerId(state.ownerId);
        if (agentToggles.current === 0) setAgentGrant(state.agentUpdatePermission);
      })
      .catch(() => {
        if (!active || revision !== gateRevision.current) return;
        toast.warning('Could not refresh access settings. Check access before sharing.');
      });
    return () => {
      active = false;
    };
  }, [open, result?.publicId]);

  // Seed any live /a link from a past session (read-only, never mints) so a page that is
  // public now can still revoke a link made while it was private. A mint in flight wins.
  useEffect(() => {
    if (!open || !result?.publicId) return;
    let active = true;
    void getShareTokenState(result.publicId)
      .then(state => {
        if (active && state.shareToken) {
          setShareToken(prev => prev ?? state.shareToken);
          setShareExpiresAt(prev => prev ?? newestExpiry(state.shareLinks));
        }
      })
      .catch(() => {
        /* best-effort seed; Create still surfaces an existing link idempotently */
      });
    return () => {
      active = false;
    };
  }, [open, result?.publicId]);

  // Detect a prior publication once the dialog is open. Default to "update" when found so
  // re-publishing lands a new version (the discoverable path); guard against a resolution
  // landing after the dialog closed.
  useEffect(() => {
    if (!open || !resolveExisting) return;
    let active = true;
    void resolveExisting()
      .then(found => {
        if (!active || !found) return;
        // `|| 1` (not `?? 1`): legacy rows report versionsCount 0 but already have
        // one served version, so treat 0 like undefined - "at least 1".
        setExisting({
          title: found.title,
          versionsCount: found.versionsCount || 1,
          slug: found.slug,
          commentPolicy: found.commentPolicy,
          discoverable: found.discoverable,
          listedInExplore: found.listedInExplore,
          teamListed:
            found.tier === 'organization' && found.visibility === 'organization' ? !!found.listedForTeam : undefined,
          pageOrgId: found.tier === 'organization' ? found.scopeId : undefined,
          exploreAudience: found.exploreAudience,
          ownerId: found.ownerId,
        });
        if (found.ownerId) setPageOwnerId(found.ownerId);
        if (found.publishedAs === 'organization' && found.scopeId) setConvertedOrgId(found.scopeId);
        setMode('update');
        // Carry the existing publication's exposure into the (now default) "update" action.
        // finalize $sets visibility/commentPolicy unconditionally from what we publish, so NOT
        // seeding these would silently widen a private page to public - and re-enable comments
        // the owner had turned off - on a plain "add a new version".
        setVisibility(found.visibility);
        setCommentsOn(found.commentPolicy === 'open' || found.commentPolicy === 'restricted');
        // Unlike visibility/commentPolicy, finalize does NOT $set discoverable, so an
        // update can't widen it. Seeded anyway so the toggle shows the artifact's real
        // current state instead of a misleading "off".
        setDiscoverableOn(!!found.discoverable);
        // Same as discoverable: a re-publish keeps the stored listing, so show it.
        setExploreOn(!!found.listedInExplore);
        setExploreAudience(found.exploreAudience ?? 'members');
      })
      .catch(() => {
        /* lookup failure -> no choice shown; publishes as new */
      });
    return () => {
      active = false;
    };
  }, [open, resolveExisting]);

  // Reopen onto an existing publication. Its live state is read from the record itself (not the
  // lookup row) so the controls show what is actually being served, gate included.
  useEffect(() => {
    if (!open || !resolvePublished) return;
    let active = true;
    setResolving(true);
    void resolvePublished()
      .then(async found => {
        if (!active || !found) return;
        const [state, links] = await Promise.all([
          getPublishedManageState(found.publicId).catch(() => null),
          getShareTokenState(found.publicId).catch(() => null),
        ]);
        if (!active) return;
        const live = state?.visibility ?? found.visibility;
        setResult({ ...found, visibility: live });
        setVisibility(live);
        if (found.publishedAs === 'organization') setConvertedOrgId(found.scopeId);
        setReopened(true);
        if (state) {
          setCommentsOn(state.commentPolicy === 'open' || state.commentPolicy === 'restricted');
          setDiscoverableOn(state.discoverable);
          setExploreOn(state.listedInExplore);
          setTeamChoice(state.listedForTeam);
          setExploreAudience(state.exploreAudience);
          setPageOwnerId(state.ownerId);
          setAgentGrant(state.agentUpdatePermission);
          setGateKind(state.accessGate?.kind ?? 'none');
          setStoredGate(state.accessGate?.kind ?? null);
          if (state.accessGate?.kind === 'domain') setGateDomainsText(state.accessGate.allowedDomains.join(', '));
        }
        if (links?.shareToken) {
          setShareToken(links.shareToken);
          setShareExpiresAt(newestExpiry(links.shareLinks));
        }
      })
      .catch(() => {
        /* lookup failure -> the plain publish form; the server still updates in place */
      })
      .finally(() => {
        if (active) setResolving(false);
      });
    return () => {
      active = false;
      // Closing mid-lookup must not leave the create button held for the next open, which may
      // come from a surface with no lookup at all (one hook instance serves many surfaces).
      setResolving(false);
    };
  }, [open, resolvePublished, setStoredGate]);

  const phase: 'choose' | 'shared' = result ? 'shared' : 'choose';
  // A new page only: an existing one keeps its publisher. An official post is always public, so a policy that
  // blocks public links rules it out.
  // Not offered next to a page that became an official post either: a second post would split its updates.
  const offeredOrg =
    phase === 'choose' && mode === 'new' && !publicLinkBlockedReason && !convertedOrg ? publisherOrg : null;
  const updatingPostOf = phase === 'choose' && mode === 'update' ? convertedOrg : null;
  const publishingAsOrg = updatingPostOf ?? (publishAs === 'organization' ? offeredOrg : null);
  const officialPostOrg = phase === 'shared' ? (publishedAsOrg ?? convertedOrg) : null;
  const isOfficial = !!publishingAsOrg || !!officialPostOrg;
  // Publishing before the stored settings are known would overwrite them.
  const officialPostPending = !!publishingAsOrg && !updatingPostOf && officialPost.status !== 'ready';
  const exploreIsOwner = pageOwnerId === null || (!!currentUserId && pageOwnerId === String(currentUserId));

  // A Team page can only become a post of its own organization, and a post is always public.
  const convertTo =
    result &&
    !officialPostOrg &&
    exploreIsOwner &&
    !publicLinkBlockedReason &&
    (result.tier !== 'organization' || result.scopeId === publisherOrg?.id)
      ? publisherOrg
      : null;

  // Explore listing is a per-page opt-in: a new page starts unlisted and is owned by whoever
  // publishes it, while updating shows the existing page's stored listing and owner.
  const changeMode = (next: PublishMode) => {
    setMode(next);
    setPolicyError(null);
    setExploreOn(next === 'update' && !!existing?.listedInExplore);
    setTeamChoice(null);
    setExploreAudience((next === 'update' && existing?.exploreAudience) || 'members');
    exploreTouched.current = false;
    setPageOwnerId(next === 'update' ? (existing?.ownerId ?? null) : null);
  };
  const url = result ? toShareUrl(result) : '';
  const isPublic = visibility === 'public';
  const exploreEligible =
    isPublic && (phase === 'shared' && storedGate !== undefined ? storedGate === null : gateKind === 'none');
  const isTeamPage =
    visibility === 'organization' && (result ? result.tier === 'organization' : team.status !== 'none');
  // What publishing as a Team page stores unless told otherwise (teamListingAfterChange on the server).
  const teamDefault = (mode === 'update' ? existing?.teamListed : undefined) ?? exploreIsOwner;
  const teamOn = teamChoice ?? teamDefault;
  const teamName = team.organization?.name;
  const missingTeam = phase === 'choose' && !publishingAsOrg && visibility === 'organization' && !team.organization;
  const teamOffered = team.status !== 'none';
  // The list can turn out empty after Team was picked (they just left); the row is gone, so its choice goes too.
  useEffect(() => {
    if (phase === 'choose' && !teamOffered) {
      setVisibility(current => (current === 'organization' ? 'private' : current));
    }
  }, [phase, teamOffered]);
  const storedListed = !!existing?.listedInExplore;
  const storedAudience = existing?.exploreAudience ?? 'members';
  // Layout, not passive: a pending passive effect would run after a quick switch to "publish as new"
  // has queued its reset, and turn the listing back on.
  useLayoutEffect(() => {
    if (phase === 'choose' && mode === 'update' && exploreEligible && !exploreTouched.current) {
      setExploreOn(storedListed);
      setExploreAudience(storedAudience);
    }
  }, [phase, mode, exploreEligible, storedListed, storedAudience]);
  const onExploreChange = useCallback(
    (next: boolean) => {
      if (exploreEligible) exploreTouched.current = true;
      setExploreOn(next);
    },
    [exploreEligible]
  );
  const onExploreAudienceChange = useCallback((next: ExploreAudience) => {
    exploreTouched.current = true;
    setExploreAudience(next);
  }, []);

  // Visibility choices, ordered by openness. The Team (org) entry appears for anyone in an organization,
  // whatever account is selected.
  //
  // In the SHARED phase we can only PATCH the existing record's `visibility` - we cannot migrate
  // its scope tier - so the offered set must be valid for the published record's tier:
  //   - user-tier page  -> Public/Private only. Moving to a team's scope requires re-publishing, not a
  //     PATCH.
  //   - org-tier page   -> Public/Team/Private. Private is valid at every tier (SCOPE_POLICY), so
  //     the owner can take a Team page back to owner-only without re-publishing it.
  // In the CHOOSE phase the publish callback maps a Team pick to a real org-tier page, so the
  // full set is safe.
  const visibilityOptions = useMemo<VisibilityOption[]>(() => {
    if (result && result.tier !== 'organization') return [PUBLIC_OPTION, PRIVATE_OPTION];
    if (result) {
      // A live Team page keeps its Team choice even for an owner who left, so its visibility is shown.
      const hint = teamName ? teamHint(teamName) : TEAM_FALLBACK_OPTION.hint;
      return [PUBLIC_OPTION, { ...TEAM_FALLBACK_OPTION, hint }, PRIVATE_OPTION];
    }
    switch (team.status) {
      case 'none':
        return [PUBLIC_OPTION, PRIVATE_OPTION];
      case 'failed':
      case 'not_member': {
        const hint = team.status === 'failed' ? TEAM_LOAD_FAILED_HINT : TEAM_NOT_MEMBER_HINT;
        return [PUBLIC_OPTION, { ...TEAM_FALLBACK_OPTION, hint, disabled: true }, PRIVATE_OPTION];
      }
      case 'loading':
        return [PUBLIC_OPTION, TEAM_FALLBACK_OPTION, PRIVATE_OPTION];
      case 'ready':
        return [PUBLIC_OPTION, { ...TEAM_FALLBACK_OPTION, hint: teamHint(teamName) }, PRIVATE_OPTION];
    }
  }, [result, team.status, teamName]);
  // Someone with one organization never picks, so the item lookup must not flash a picker at them.
  const showTeamPicker =
    phase === 'choose' &&
    (team.status === 'loading' ? team.organizations.length !== 1 : team.canPick && visibility === 'organization');

  /** The staged gate as API input; 'invalid' blocks submission with a specific message. */
  const buildGateInput = (): PublishAccessGateInput | 'invalid' => {
    if (gateKind === 'none') return null;
    if (gateKind === 'passphrase') {
      if (gatePassphrase.length < 8) {
        toast.error('Passphrase must be at least 8 characters');
        return 'invalid';
      }
      return { kind: 'passphrase', passphrase: gatePassphrase };
    }
    const domains = parseDomains(gateDomainsText);
    if (!domains) {
      toast.error('Enter 1-20 valid domains (like acme.com), separated by commas');
      return 'invalid';
    }
    return { kind: 'domain', allowedDomains: domains };
  };

  /**
   * After a failed save, show what the server holds rather than what was asked for: a republish keeps
   * earlier settings, and a save whose response was lost may still have landed.
   * `failed` carries the wanted value of each setting whose save failed.
   */
  const showStoredSettings = async (publicId: string, failed: { comments?: boolean; listing?: boolean }) => {
    const comments = failed.comments !== undefined;
    const listing = failed.listing !== undefined;
    if (!comments && !listing) return;
    const viewRevision = agentViewRevision.current;
    const stored = await getPublishedManageState(publicId).catch(() => null);
    // The dialog moved on while this read was out, so there is no form left to correct.
    if (viewRevision !== agentViewRevision.current) return;
    if (!stored) {
      setUnknownSettings({ comments, listing });
      toast.warning('Published, but some settings could not be confirmed - check them below.');
      return;
    }
    const storedComments = stored.commentPolicy !== 'none';
    if (comments) {
      setCommentsOn(storedComments);
      if (storedComments !== failed.comments) {
        toast.warning('Published, but the comments setting failed - you can toggle it below.');
      }
    }
    if (listing) {
      setDiscoverableOn(stored.discoverable);
      if (stored.discoverable !== failed.listing) {
        toast.warning('Published, but the search-listing setting failed - you can toggle it below.');
      }
    }
  };

  const recheckSettings = async () => {
    if (busy || !result) return;
    const viewRevision = agentViewRevision.current;
    setBusy(true);
    const stored = await getPublishedManageState(result.publicId).catch(() => null);
    // The dialog moved to another page while this read was out.
    if (viewRevision !== agentViewRevision.current) return;
    setBusy(false);
    if (!stored) {
      toast.error('Could not check the settings. Try again.');
      return;
    }
    if (unknownSettings.comments) setCommentsOn(stored.commentPolicy !== 'none');
    if (unknownSettings.listing) setDiscoverableOn(stored.discoverable);
    setUnknownSettings({ comments: false, listing: false });
  };

  const publishOfficial = async (organization: OfficialPublisherOrg) => {
    if (!publish || officialPostPending) return;
    // Closing the dialog does not stop the publish: the settings are still saved, but a dialog opened since then
    // is another view, and nothing here may change it.
    const viewRevision = agentViewRevision.current;
    const viewIsCurrent = () => viewRevision === agentViewRevision.current;
    const nextPolicy: CommentPolicy = !officialCommentsOn
      ? 'none'
      : storedPost?.commentPolicy === 'restricted'
        ? 'restricted'
        : 'open';
    setBusy(true);
    setPolicyError(null);
    try {
      const published = await publish('public', {
        ...(updatingPostOf ? { mode: 'update', existingSlug: existing?.slug } : { mode: 'new' }),
        officialOrgId: organization.id,
      });
      // Written both ways: publishing the same source again updates a post with its own settings.
      const failed: { comments?: boolean; listing?: boolean } = {};
      await updatePublishedCommentPolicy(published.publicId, nextPolicy).catch(() => {
        failed.comments = officialCommentsOn;
      });
      await updatePublishedDiscoverable(published.publicId, officialDiscoverableOn).catch(() => {
        failed.listing = officialDiscoverableOn;
      });
      if (!viewIsCurrent()) {
        if (failed.comments === undefined && failed.listing === undefined) {
          toast.success(`Published as ${organization.name}`);
        } else {
          toast.warning(`Published as ${organization.name}, but its comment or search settings were not all saved.`);
        }
        return;
      }
      setCommentsOn(officialCommentsOn);
      setDiscoverableOn(officialDiscoverableOn);
      await showStoredSettings(published.publicId, failed);
      if (!viewIsCurrent()) return;
      setVisibility('public');
      setGateKind('none');
      setGateTouched(false);
      setPublishedAsOrg(organization);
      setResult(published);
    } catch (err) {
      const message = officialErrorMessage(err, organization.name);
      if (viewIsCurrent()) setPolicyError(message);
      toast.error(message);
    } finally {
      if (viewIsCurrent()) setBusy(false);
    }
  };

  const showConverted = (organization: OfficialPublisherOrg, post: PublishResult) => {
    setVisibility('public');
    setStoredGate(null);
    setGateKind('none');
    setGatePassphrase('');
    setGateDomainsText('');
    setGateTouched(false);
    setAgentGrant(null);
    setPolicyError(null);
    setPublishedAsOrg(organization);
    setConvertedOrgId(organization.id);
    setExisting(current => (current ? { ...current, slug: post.slug } : current));
    setResult(post);
    focusTitleAfterConvert.current = true;
    for (const queryKey of [
      ['artifact-library'],
      ['artifact-live-pages'],
      ['published-artifacts', 'mine'],
      ['explore'],
      ['official-post-count', organization.id],
    ]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  };

  const unpublishOfficial = async () => {
    if (!result) return;
    const viewRevision = agentViewRevision.current;
    setBusy(true);
    try {
      await deletePublishedArtifact(result.publicId);
      toast.success('Unpublished. The link no longer works.');
      if (viewRevision === agentViewRevision.current) onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      if (viewRevision === agentViewRevision.current) setBusy(false);
    }
  };

  // Phase 1 -> publish with the chosen visibility.
  const handleCreate = async () => {
    if (!publish) return;
    if (publishingAsOrg) return publishOfficial(publishingAsOrg);
    if (missingTeam || (visibility === 'public' && publicLinkBlockedReason)) return;
    const teamOrg = visibility === 'organization' ? team.organization : null;
    // Validate the staged gate BEFORE publishing so a typo'd passphrase doesn't
    // leave the page momentarily open-public.
    const stagedGate = isPublic && gateTouched ? buildGateInput() : null;
    if (stagedGate === 'invalid') return;
    setBusy(true);
    setPolicyError(null);
    try {
      const r = await publish(visibility, {
        mode,
        existingSlug: existing?.slug,
        ...(teamOrg ? { organizationId: teamOrg.id } : {}),
      });
      if (teamOrg) team.rememberPublished();
      if (stagedGate) {
        await updatePublishedAccessGate(r.publicId, stagedGate).then(
          () => setStoredGate(stagedGate.kind),
          () => {
            toast.warning('Published, but protecting the link failed - set access below before sharing.');
          }
        );
      }
      // The publish callback creates the item with the server-default comment policy
      // ('none'); if the user left comments enabled, turn them on. Re-assert the PRESERVED
      // policy, not a blanket 'open': the binary toggle can't express 'restricted', so
      // collapsing comments-on to 'open' on an update would silently WIDEN a policy the
      // owner had constrained. A fresh enable (prior was 'none'/new, or a reply/fabfile with
      // no prior publication) still opens.
      const failed: { comments?: boolean; listing?: boolean } = {};
      if (commentsOn) {
        const nextPolicy: CommentPolicy = existing?.commentPolicy === 'restricted' ? 'restricted' : 'open';
        await updatePublishedCommentPolicy(r.publicId, nextPolicy).catch(() => {
          failed.comments = true;
        });
      }
      // Search listing. `finalize` does not $set `discoverable` (unlike commentPolicy), so
      // a re-publish PRESERVES whatever was stored - which means the OFF direction has to
      // be written explicitly too, or a listed artifact can never be de-listed from this
      // dialog. Hence "on change", not "when on": `wanted` is what the user is asking for,
      // `existing?.discoverable` is what storage currently holds.
      //
      // The visibility/gate guard forces `wanted` to false rather than skipping the call:
      // staging the switch ON and then picking Private (or adding a gate) hides the
      // control, and persisting `true` there would arm a silent opt-in that fires the
      // moment someone widens the artifact back to public. A failed call leaves the
      // artifact at its stored value, and the server de-arms on any downgrade anyway.
      const wanted = discoverableOn && visibility === 'public' && gateKind === 'none';
      if (wanted !== !!existing?.discoverable) {
        await updatePublishedDiscoverable(r.publicId, wanted).catch(() => {
          failed.listing = wanted;
        });
      }
      await showStoredSettings(r.publicId, failed);
      // Explore listing, written on change for the same reason. The toggle already dropped a held
      // choice once a gate or a non-public visibility was picked; the guard repeats that rule.
      // "Publish as new" makes a separate page, which starts unlisted whatever the earlier one holds.
      const storedExplore = mode === 'update' && !!existing?.listedInExplore;
      // Turning it on is the owner's alone; anyone managing the page may still turn it off.
      const wantExplore = exploreOn && visibility === 'public' && gateKind === 'none' && exploreIsOwner;
      const widensExplore =
        wantExplore && exploreAudience === 'everyone' && !(storedExplore && storedAudience === 'everyone');
      if (wantExplore !== storedExplore || widensExplore) {
        try {
          await updatePublishedListedInExplore(r.publicId, wantExplore, widensExplore ? 'everyone' : undefined);
          if (wantExplore) {
            toast.success(storedExplore ? EXPLORE_LISTING_COPY.everyoneToast : EXPLORE_LISTING_COPY.listedToast);
          }
          void queryClient.invalidateQueries({ queryKey: ['artifact-library'] });
        } catch {
          setExploreOn(storedExplore);
          setExploreAudience(storedExplore ? storedAudience : 'members');
          toast.warning(
            wantExplore && storedExplore
              ? 'Published, but showing it to everyone in Explore failed - you can try again below.'
              : wantExplore
                ? 'Published, but showing it in Explore failed - you can turn it on below.'
                : 'Published, but removing it from Explore failed - you can turn it off below.'
          );
        }
      }
      if (isTeamPage) {
        let stored = teamDefault;
        if (teamOn !== teamDefault) {
          try {
            await updatePublishedListedForTeam(r.publicId, teamOn);
            stored = teamOn;
            if (teamOn) toast.success(EXPLORE_LISTING_COPY.teamListedToast);
            void queryClient.invalidateQueries({ queryKey: ['artifact-library'] });
          } catch {
            toast.warning(
              teamOn
                ? 'Published, but showing it in Explore failed - you can turn it on below.'
                : 'Published, but removing it from Explore failed - you can turn it off below.'
            );
          }
        }
        setTeamChoice(stored);
        void queryClient.invalidateQueries({ queryKey: ['explore'] });
      }
      // This is a page of the user's own, even when made next to one that became an official post.
      setConvertedOrgId(null);
      setPublishedAsOrg(null);
      setResult(r);
    } catch (err) {
      const leftTeam = teamOrg && isNotOrganizationMemberError(err);
      const message = leftTeam
        ? `You are no longer a member of ${teamOrg.name}.${team.canPick ? ' Choose another organization.' : ''}`
        : errorMessage(err);
      if (leftTeam) team.reload();
      setPolicyError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  // Toggle comments. Live-PATCH once published; otherwise just stage the choice.
  const onToggleComments = async (next: boolean) => {
    if (busy) return;
    if (phase !== 'shared' || !result) {
      if (publishingAsOrg) setOfficialChoice(current => ({ ...current, comments: next }));
      else setCommentsOn(next);
      return;
    }
    const prev = commentsOn;
    const commentPolicy: CommentPolicy = next ? 'open' : 'none';
    setCommentsOn(next);
    setBusy(true);
    try {
      await updatePublishedCommentPolicy(result.publicId, commentPolicy);
      // "Publish new version" writes the stored settings back, so they must follow a change made here.
      setExisting(current => (current ? { ...current, commentPolicy } : current));
      toast.success(next ? 'Comments enabled' : 'Comments turned off');
    } catch {
      setCommentsOn(prev);
      toast.error('Failed to update comments');
    } finally {
      setBusy(false);
    }
  };

  // Toggle search-engine listing. Live-PATCH once published; otherwise stage the choice.
  const onToggleDiscoverable = async (next: boolean) => {
    if (busy) return;
    if (phase !== 'shared' || !result) {
      if (publishingAsOrg) setOfficialChoice(current => ({ ...current, listing: next }));
      else setDiscoverableOn(next);
      return;
    }
    const prev = discoverableOn;
    setDiscoverableOn(next);
    setBusy(true);
    try {
      await updatePublishedDiscoverable(result.publicId, next);
      setExisting(current => (current ? { ...current, discoverable: next } : current));
      toast.success(
        next
          ? 'Search engines may now list this page'
          : 'Hidden from search engines - the link still works for anyone you send it to'
      );
    } catch {
      setDiscoverableOn(prev);
      toast.error('Failed to update search listing');
    } finally {
      setBusy(false);
    }
  };

  // Grant or revoke the standing permission. Only offered once published; the server pins a grant to the
  // visibility at grant time, so a later visibility change pauses it until the page goes back to that
  // visibility or the owner turns it on again at the new one.
  const onToggleAgentUpdates = async (next: boolean) => {
    if (busy || !result) return;
    const viewRevision = agentViewRevision.current;
    const publicId = result.publicId;
    const prev = agentGrant;
    agentToggles.current += 1;
    setAgentGrant(next ? { visibility } : null);
    setBusy(true);
    try {
      await setAgentUpdatePermission(publicId, next);
      if (viewRevision !== agentViewRevision.current) return;
      toast.success(next ? 'Agents can update this page' : 'Agent updates now ask you first');
    } catch (err) {
      if (viewRevision !== agentViewRevision.current) return;
      setAgentGrant(prev);
      // A refusal carries its reason (e.g. only the owner can grant), so show it rather than a generic failure.
      toast.error(
        (isAxiosError(err) && (err.response?.data as { error?: string } | undefined)?.error) ||
          'Failed to update agent permission'
      );
    } finally {
      if (viewRevision === agentViewRevision.current) setBusy(false);
    }
  };

  // Phase 2 -> change visibility of the already-published item (live PATCH).
  const changeVisibilityLive = async (next: PublishVisibility) => {
    if (!result || next === visibility) return;
    const prev = visibility;
    setVisibility(next);
    setBusy(true);
    try {
      await updatePublishedVisibility(result.publicId, next);
      // Leaving public cleared the Explore listing on the server.
      if (next !== 'public') setExploreOn(false);
      // The server shows a page its owner just shared with the team, and takes it out on the way back.
      setTeamChoice(result.tier === 'organization' && next === 'organization' && exploreIsOwner);
      void queryClient.invalidateQueries({ queryKey: ['explore'] });
      toast.success(next === 'public' ? 'Now public - anyone with the link can view' : `Visibility set to ${next}`);
    } catch (err) {
      setVisibility(prev);
      const message = errorMessage(err);
      setPolicyError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  };

  const onPick = (next: PublishVisibility) => {
    if (busy) return;
    if (next === 'public' && publicLinkBlockedReason) return;
    if (visibilityOptions.some(option => option.value === next && option.disabled)) return;
    // Leaving public retires a staged search-listing choice rather than parking it on a
    // hidden control. Re-picking Public starts from off, so listing is always a choice
    // made against the exposure the artifact actually has.
    if (next !== 'public') setDiscoverableOn(false);
    if (phase === 'shared') {
      void changeVisibilityLive(next);
      return;
    }
    // On a Team page the switch shows the team listing, so it no longer drops a held public choice itself.
    if (next === 'organization') setExploreOn(false);
    setVisibility(next);
  };

  const readStoredGate = async () => {
    if (!result) return;
    const revision = gateRevision.current;
    try {
      const state = await getPublishedManageState(result.publicId);
      // A clear (or a reopen) that landed while this read was out is newer than what it returned.
      if (revision !== gateRevision.current) return;
      setStoredGate(state.accessGate?.kind ?? null);
    } catch {
      /* the refusal toast already said why; the seed read's own warning covers an unreadable record */
    }
  };

  // Clear a gate stored on a non-public page (the same PATCH and confirmation AccessGateEditor uses).
  // Its private links stop asking for it, so the last of them can be revoked.
  const clearStoredGate = async () => {
    if (!result || busy) return;
    setBusy(true);
    try {
      await updatePublishedAccessGate(result.publicId, null);
      setStoredGate(null);
      // Drop the draft that was seeded from the stored gate, so a later switch to Public starts open.
      setGateKind('none');
      setGatePassphrase('');
      setGateDomainsText('');
      setGateTouched(false);
      focusRevokeAfterClear.current = true;
      toast.success(STORED_GATE_CLEARED_MESSAGE);
      // Not opened from the Live Artifacts tab, so its row badge is refreshed by a refetch.
      void queryClient.invalidateQueries({ queryKey: ['published-artifacts', 'mine'] });
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
      setConfirmingClear(false);
    }
  };

  // Waits for the confirmation to close as well: its focus restore runs on unmount and would undo this.
  useEffect(() => {
    if (!focusRevokeAfterClear.current || confirmingClear) return;
    focusRevokeAfterClear.current = false;
    revokeButtonRef.current?.focus();
  }, [confirmingClear]);

  const reloadAgentGrant = async (publicId: string, viewRevision: number): Promise<void> => {
    if (viewRevision !== agentViewRevision.current) return;
    const toggles = agentToggles.current;
    const revision = gateRevision.current;
    const state = await getPublishedManageState(publicId).catch(() => null);
    // A flip or a reopen that landed while this read was out is newer than what it returned.
    if (
      state &&
      viewRevision === agentViewRevision.current &&
      toggles === agentToggles.current &&
      revision === gateRevision.current
    ) {
      setAgentGrant(state.agentUpdatePermission);
    }
  };

  // No-sign-in link (`/a/<token>`): mint on demand, rotate (revokes old links), or revoke.
  const runShareToken = async (
    action: () => Promise<MintedLink | null>,
    successMsg: string,
    revoking = false
  ): Promise<void> => {
    if (!result || shareBusy || (!revoking && publicLinkBlockedReason)) return;
    const viewRevision = agentViewRevision.current;
    const publicId = result.publicId;
    setShareBusy(true);
    try {
      const minted = await action();
      if (viewRevision !== agentViewRevision.current) return;
      // A mint can clear the agent grant (shareLinks.ts), so read the grant back rather than re-derive the rule.
      if (minted) void reloadAgentGrant(publicId, viewRevision);
      setShareToken(minted?.shareToken ?? null);
      setShareExpiresAt(minted ? mintedExpiry(minted) : null);
      toast.success(successMsg);
    } catch (err) {
      if (viewRevision !== agentViewRevision.current) return;
      toast.error(errorMessage(err));
      // A refusal means a gate is stored whatever this dialog last read, so learn which kind and
      // offer its Clear action instead of leaving the owner with only the message.
      if (isRevokeOrphanGateRefusal(err)) void readStoredGate();
    } finally {
      if (viewRevision === agentViewRevision.current) setShareBusy(false);
    }
  };
  const onCreateShareToken = () =>
    runShareToken(
      () => createOrGetShareToken(result!.publicId, { expiresAt: shareExpiryIso(shareExpiry) }),
      'Link created'
    );
  const onRegenerateShareToken = () =>
    runShareToken(
      () => regenerateShareToken(result!.publicId, shareExpiryIso(shareExpiry)),
      'Link regenerated - the old link no longer works'
    );
  const onRevokeShareToken = () =>
    runShareToken(
      async () => {
        await revokeShareToken(result!.publicId);
        return null;
      },
      'Link turned off',
      true
    );

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Link copied to clipboard!');
    } catch {
      toast.error("Couldn't copy - select the URL manually");
    }
  };

  // Phase 2 -> apply the staged access gate to the live item (explicit button,
  // since passphrase/domains need typing before they're applyable).
  const applyGateLive = async () => {
    if (!result || busy) return;
    const gate = buildGateInput();
    if (gate === 'invalid') return;
    setBusy(true);
    try {
      await updatePublishedAccessGate(result.publicId, gate);
      setGateTouched(false);
      setGatePassphrase('');
      // Embedding is open-public only, so hide the embed editor the moment a gate
      // goes on (and reveal it again when the gate is cleared) - matches the server rule.
      setStoredGate(gate ? gate.kind : null);
      // The PATCH above left open-public, so the server de-armed `discoverable`. Mirror
      // that here rather than leaving the switch showing a value storage no longer holds.
      // Clearing a gate does NOT restore it - re-opting-in is an explicit choice.
      if (gate !== null) setDiscoverableOn(false);
      if (gate !== null) setExploreOn(false);
      toast.success(
        gate === null
          ? 'Link is open to anyone again'
          : gate.kind === 'passphrase'
            ? 'Passphrase set - share it with your viewers'
            : 'Domain restriction applied'
      );
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const onPickGate = (next: GateKind) => {
    if (busy) return;
    // Deliberately does NOT touch discoverableOn. Unlike a visibility pick, a gate pick is
    // not persisted here - it waits for the explicit "Update access" button - so resetting
    // now would make the switch disagree with storage the moment the user picks `none`
    // again. applyGateLive does the reset, once the gate is actually live and the server
    // has de-armed the flag. While gated the switch is hidden anyway, and the staged-
    // publish path forces `wanted` to false independently.
    setGateKind(next);
    setGateTouched(true);
  };

  return (
    <Modal open={open} onClose={onClose}>
      <ModalDialog
        sx={{ maxWidth: 640, width: '100%', maxHeight: '90vh', overflow: 'auto' }}
        data-testid="publish-share-modal"
      >
        <ModalClose />
        <Typography ref={titleRef} tabIndex={-1} level="title-lg" sx={{ mb: 0.5, outline: 'none' }}>
          {officialPostOrg
            ? `Published as ${officialPostOrg.name}`
            : phase === 'shared'
              ? reopened
                ? 'Already shared'
                : 'Shared & ready'
              : 'Share'}
        </Typography>
        <Typography level="body-sm" textColor="text.secondary" sx={{ mb: 2 }} data-testid="publish-share-intro">
          {officialPostOrg
            ? officialPostOrg.slug
              ? `This post is live on the ${officialPostOrg.name} feed.`
              : 'This post is live. Anyone with the link can read it.'
            : phase === 'shared'
              ? reopened
                ? 'This is already published. Change who can see it below - choosing Private stops this link from working for anyone else.'
                : 'Send the link, or change who can see it below.'
              : resolving
                ? 'Checking whether this is already shared...'
                : 'Choose who can see this, then create the link. Nothing is published until you do.'}
        </Typography>

        {phase === 'choose' && existing && (
          <FormControl sx={{ mb: 2 }}>
            <FormLabel>This artifact is already published</FormLabel>
            <RadioGroup
              value={mode}
              onChange={e => changeMode(e.target.value as PublishMode)}
              data-testid="publish-share-mode"
              sx={{ gap: 1 }}
            >
              <Radio
                value="update"
                disabled={busy}
                data-testid="publish-share-mode-update"
                label={`Update "${existing.title}" - adds a new version if the content is new to this page`}
              />
              <Radio
                value="new"
                disabled={busy}
                data-testid="publish-share-mode-new"
                label="Publish as new - a separate page"
              />
            </RadioGroup>
            {mode === 'update' && (
              <Typography
                level="body-xs"
                textColor="text.tertiary"
                sx={{ mt: 0.75 }}
                data-testid="publish-share-update-helper"
              >
                {existing.versionsCount >= 2
                  ? `Currently ${existing.versionsCount} versions. Changed content becomes the newest, switchable on the published page. If it matches a version already in the history, no new version is added and the page switches to that existing version.`
                  : 'Changed content adds a 2nd version and turns on the version switcher on the published page. If it matches the current version, no new version is added.'}
              </Typography>
            )}
          </FormControl>
        )}

        {offeredOrg && (
          <PublishAsPicker
            organization={offeredOrg}
            value={publishAs}
            onChange={next => {
              setPolicyError(null);
              setPublishAs(next);
            }}
            disabled={busy}
          />
        )}
        {publishingAsOrg && policyError && (
          <Alert color="warning" data-testid="publish-share-as-error" sx={{ mb: 2 }}>
            {policyError}
          </Alert>
        )}
        {publishingAsOrg && !updatingPostOf && officialPost.status === 'failed' && (
          <Alert
            color="warning"
            data-testid="publish-share-official-lookup-error"
            sx={{ mb: 2 }}
            endDecorator={
              <Button
                size="sm"
                variant="soft"
                color="warning"
                onClick={retryOfficialPost}
                data-testid="publish-share-official-lookup-retry"
              >
                Try again
              </Button>
            }
          >
            {`Couldn't check whether ${publishingAsOrg.name} already published this.`}
          </Alert>
        )}

        {!isOfficial && (
          <FormControl sx={{ mb: 2 }}>
            <FormLabel>Visibility</FormLabel>
            {linkBlockedNotice && (
              <Alert color="warning" data-testid="publish-sharing-policy-explanation" sx={{ mb: 1 }}>
                {linkBlockedNotice}
              </Alert>
            )}
            {policyError && (
              <Alert color="warning" data-testid="publish-sharing-policy-error" sx={{ mb: 1 }}>
                {policyError}
              </Alert>
            )}
            <RadioGroup
              value={visibility}
              onChange={e => onPick(e.target.value as PublishVisibility)}
              data-testid="publish-share-visibility"
              sx={{ gap: 1 }}
            >
              {visibilityOptions.map(o => {
                const selected = visibility === o.value;
                const linkNote = phase === 'shared' && o.value !== 'public' ? privateLinkHintNote(storedGate) : null;
                return (
                  <Box
                    key={o.value}
                    onClick={() => onPick(o.value)}
                    data-testid={`publish-share-visibility-${o.value}`}
                    sx={{
                      p: 1,
                      borderRadius: 'sm',
                      border: '1px solid',
                      borderColor: selected ? 'primary.500' : 'divider',
                      bgcolor: selected ? 'primary.softBg' : 'transparent',
                      cursor: busy || o.disabled ? 'default' : 'pointer',
                      transition: 'border-color .15s, background-color .15s',
                    }}
                  >
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
                      <Radio
                        value={o.value}
                        disabled={busy || o.disabled || (o.value === 'public' && !!publicLinkBlockedReason)}
                      />
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flex: 1 }}>
                        <AccessIcon
                          access={getPublishAccess({ visibility: o.value })}
                          data-testid={`publish-share-visibility-${o.value}-icon`}
                        />
                        <Box>
                          <Typography level="title-sm" sx={{ lineHeight: 1.2 }}>
                            {o.label}
                          </Typography>
                          <Typography
                            level="body-xs"
                            textColor="text.tertiary"
                            data-testid={`publish-share-visibility-${o.value}-hint`}
                          >
                            {linkNote ? `${o.hint}. ${linkNote}` : o.hint}
                          </Typography>
                        </Box>
                      </Box>
                    </Box>
                    {o.value === 'organization' && showTeamPicker && (
                      <TeamOrganizationPicker
                        organizations={team.organizations}
                        value={team.organization?.id ?? null}
                        onChange={organizationId => {
                          setPolicyError(null);
                          team.pick(organizationId);
                        }}
                        loading={team.status === 'loading'}
                        disabled={busy}
                      />
                    )}
                  </Box>
                );
              })}
            </RadioGroup>
            {/* Only assert open exposure when we KNOW it's open - i.e. a fresh
              publish the user hasn't gated. For an already-published artifact
              (update flow) the modal doesn't load the existing gate, so claiming
              "anyone with the link" would be a falsehood when a gate is set; the
              Access note below tells the truth instead. */}
            {isPublic &&
              gateKind === 'none' &&
              !existing &&
              !gateTouched &&
              (phase === 'choose' || storedGate === null) && (
                <AccessNote access="public" data-testid="publish-share-public-note">
                  Anyone with the link can view this. It stays out of search engines unless you turn on &quot;Show in
                  search results&quot; below.
                </AccessNote>
              )}
          </FormControl>
        )}

        {!isOfficial && isPublic && (
          <FormControl sx={{ mb: 2 }}>
            <FormLabel>Access</FormLabel>
            {existing && !gateTouched && (
              // Update flow: the modal doesn't hydrate the existing gate, so this
              // control starts neutral. Reassure the owner their current setting
              // is untouched - handleCreate only sends a gate when gateTouched.
              <Typography
                level="body-xs"
                textColor="text.tertiary"
                sx={{ mb: 0.75 }}
                data-testid="publish-share-gate-preserved"
              >
                Any existing access setting is kept unless you change it here.
              </Typography>
            )}
            <RadioGroup
              value={gateKind}
              onChange={e => onPickGate(e.target.value as GateKind)}
              data-testid="publish-share-gate"
              sx={{ gap: 0.75 }}
            >
              {GATE_OPTIONS.map(o => {
                const selected = gateKind === o.value;
                return (
                  <Box
                    key={o.value}
                    onClick={() => onPickGate(o.value)}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 1.25,
                      p: 1,
                      borderRadius: 'sm',
                      border: '1px solid',
                      borderColor: selected ? 'primary.500' : 'divider',
                      bgcolor: selected ? 'primary.softBg' : 'transparent',
                      cursor: busy ? 'default' : 'pointer',
                      transition: 'border-color .15s, background-color .15s',
                    }}
                  >
                    <Radio
                      value={o.value}
                      disabled={busy}
                      aria-label={o.label}
                      data-testid={`publish-share-gate-${o.value}`}
                    />
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flex: 1 }}>
                      <AccessIcon access={o.access} data-testid={`publish-share-gate-${o.value}-icon`} />
                      <Box>
                        <Typography level="title-sm" sx={{ lineHeight: 1.2 }}>
                          {o.label}
                        </Typography>
                        <Typography level="body-xs" textColor="text.tertiary">
                          {o.hint}
                        </Typography>
                      </Box>
                    </Box>
                  </Box>
                );
              })}
            </RadioGroup>
            {gateKind === 'passphrase' && (
              <Box sx={{ mt: 1 }}>
                <Input
                  type="password"
                  placeholder="Passphrase (8+ characters)"
                  value={gatePassphrase}
                  disabled={busy}
                  onChange={e => {
                    setGatePassphrase(e.target.value);
                    setGateTouched(true);
                  }}
                  slotProps={{ input: { 'data-testid': 'publish-share-gate-passphrase', autoComplete: 'off' } }}
                />
                <Typography level="body-xs" textColor="text.tertiary" sx={{ mt: 0.5 }}>
                  Share it however you like - anyone with the link and passphrase can view. It&apos;s stored only as a
                  hash; to change it later, set a new one.
                </Typography>
              </Box>
            )}
            {gateKind === 'domain' && (
              <Box sx={{ mt: 1 }}>
                <Input
                  placeholder="acme.com, partner.co"
                  value={gateDomainsText}
                  disabled={busy}
                  onChange={e => {
                    setGateDomainsText(e.target.value);
                    setGateTouched(true);
                  }}
                  slotProps={{ input: { 'data-testid': 'publish-share-gate-domains' } }}
                />
                <Typography level="body-xs" textColor="text.tertiary" sx={{ mt: 0.5 }}>
                  Viewers sign in (or sign up free) with a verified email on one of these domains.
                </Typography>
              </Box>
            )}
            {phase === 'shared' && gateTouched && (
              <Button
                size="sm"
                variant="outlined"
                onClick={() => void applyGateLive()}
                loading={busy}
                sx={{ mt: 1, alignSelf: 'flex-start' }}
                data-testid="publish-share-gate-apply"
              >
                Update access
              </Button>
            )}
          </FormControl>
        )}

        {/* Search listing. Offered ONLY for an ungated public item, matching the server
            rule (discoverable is ANDed with isOpenPublic on every request) - showing it
            for a private or gated item would promise something that never takes effect. */}
        {(isOfficial || (isPublic && gateKind === 'none')) && (
          <FormControl
            orientation="horizontal"
            sx={{ mb: 2, justifyContent: 'space-between', alignItems: 'center', gap: 1 }}
          >
            {/* flex: 1 + minWidth: 0 here and flexShrink: 0 on the Switch stop the long helper from squeezing
                the switch on narrow screens. Keep in sync with DiscoverableToggle. */}
            <Box
              sx={{ display: 'flex', alignItems: 'center', gap: 1, flex: 1, minWidth: 0 }}
              data-testid="publish-share-discoverable-text"
            >
              <TravelExploreIcon fontSize="small" />
              <Box>
                <FormLabel sx={{ mb: 0 }}>Show in search results</FormLabel>
                {/* FormHelperText, not Typography: only a FormHelperText child registers itself into
                    Joy's FormControl context and lands in the switch's aria-describedby, so a screen-
                    reader user actually hears this caveat instead of just the label. */}
                <FormHelperText sx={{ color: 'text.tertiary' }}>
                  {isOfficial
                    ? 'Let Google and other search engines list this post.'
                    : "Off by default. When off, the link still works for anyone you send it to - it just won't show up in Google. Link previews in chat apps work either way."}
                </FormHelperText>
              </Box>
            </Box>
            {unknownSettings.listing ? (
              <RecheckSetting setting="listing" disabled={busy} onRecheck={recheckSettings} />
            ) : (
              <Switch
                checked={publishingAsOrg ? officialDiscoverableOn : discoverableOn}
                disabled={busy || officialPostPending}
                sx={{ flexShrink: 0 }}
                data-testid="publish-share-discoverable-switch"
                onChange={e => void onToggleDiscoverable(e.target.checked)}
                // On the INPUT slot, not the root: Joy spreads bare props to the root span,
                // where a test can't read `.checked`.
                slotProps={{ input: { 'data-testid': 'publish-share-discoverable-toggle' } }}
              />
            )}
          </FormControl>
        )}

        {/* Stays visible (disabled) when the page cannot be listed, so the owner learns why. Once
            published, eligibility follows the stored gate: a picked gate waits for "Update access". */}
        {!isOfficial && (
          <Box sx={{ mb: 2 }}>
            <ExploreListingToggle
              key={result?.publicId}
              publicId={result?.publicId}
              listed={isTeamPage ? teamOn : exploreOn}
              onListedChange={isTeamPage ? setTeamChoice : onExploreChange}
              audience={exploreAudience}
              onAudienceChange={onExploreAudienceChange}
              eligible={exploreEligible || isTeamPage}
              team={isTeamPage ? { name: teamName } : undefined}
              teamOffered={
                visibility === 'private' && visibilityOptions.some(option => option.value === 'organization')
              }
              isOwner={exploreIsOwner}
              disabled={busy}
              testIdPrefix="publish-share-explore-listing"
            />
          </Box>
        )}

        <FormControl
          orientation="horizontal"
          sx={{ mb: 2, justifyContent: 'space-between', alignItems: 'center', gap: 1 }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <ChatBubbleOutlineIcon fontSize="small" />
            <Box>
              <FormLabel sx={{ mb: 0 }}>Allow comments</FormLabel>
              <Typography level="body-xs" textColor="text.tertiary">
                Viewers can leave feedback; you can AI-revise from it.
              </Typography>
            </Box>
          </Box>
          {unknownSettings.comments ? (
            <RecheckSetting setting="comments" disabled={busy} onRecheck={recheckSettings} />
          ) : (
            <Switch
              checked={publishingAsOrg ? officialCommentsOn : commentsOn}
              disabled={busy || officialPostPending}
              onChange={e => void onToggleComments(e.target.checked)}
              slotProps={{ input: { 'data-testid': 'publish-share-comments-toggle' } }}
            />
          )}
        </FormControl>

        {phase === 'shared' && result && !isOfficial && (
          <FormControl
            orientation="horizontal"
            sx={{ mb: 2, justifyContent: 'space-between', alignItems: 'center', gap: 1 }}
          >
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flex: 1, minWidth: 0 }}>
              <SmartToyOutlinedIcon fontSize="small" />
              <Box>
                <FormLabel sx={{ mb: 0 }}>Let agents update this page</FormLabel>
                <FormHelperText sx={{ color: 'text.tertiary' }} data-testid="publish-share-agent-updates-text">
                  {agentGrant && agentGrant.visibility !== visibility
                    ? `Paused: you allowed this while the page was ${accessLabel(agentGrant.visibility)}, and it resumes if the page goes back. Turn it on again to allow it at ${accessLabel(visibility)}.`
                    : `Your API keys can republish, restore and comment without asking while the page stays ${accessLabel(visibility)}. Unpublishing, sharing and showing it to more people always ask.`}
                </FormHelperText>
              </Box>
            </Box>
            <Switch
              checked={!!agentGrant && agentGrant.visibility === visibility}
              disabled={busy}
              sx={{ flexShrink: 0 }}
              onChange={e => void onToggleAgentUpdates(e.target.checked)}
              slotProps={{ input: { 'data-testid': 'publish-share-agent-updates-toggle' } }}
            />
          </FormControl>
        )}

        {phase === 'choose' && incompleteWarning && (
          <Alert
            color="warning"
            variant="soft"
            sx={{ mb: 2, flexDirection: 'column', alignItems: 'flex-start', gap: 1 }}
            data-testid="publish-share-incomplete-warning"
          >
            <Typography level="title-sm">{ELISION_PUBLISH_TITLE}</Typography>
            <Typography level="body-sm">{incompleteWarning}</Typography>
            <Checkbox
              size="sm"
              checked={incompleteAck}
              onChange={e => setIncompleteAck(e.target.checked)}
              label="Publish anyway"
              slotProps={{ input: { 'data-testid': 'publish-share-incomplete-ack' } }}
            />
          </Alert>
        )}

        {phase === 'choose' ? (
          <Button
            onClick={() => void handleCreate()}
            loading={busy}
            disabled={resolving || officialPostPending || missingTeam || (!!incompleteWarning && !incompleteAck)}
            startDecorator={publishingAsOrg ? <VerifiedOutlinedIcon /> : <PublicIcon />}
            data-testid="publish-share-create"
          >
            {publishingAsOrg
              ? `Publish as ${publishingAsOrg.name}`
              : mode === 'update'
                ? 'Publish new version'
                : 'Create share link'}
          </Button>
        ) : (
          <>
            <Box sx={{ display: 'flex', gap: 1, mb: 2 }}>
              <Input
                value={url}
                readOnly
                slotProps={{ input: { 'data-testid': 'publish-share-url', onFocus: e => e.currentTarget.select() } }}
                sx={{ flex: 1, fontFamily: 'monospace', fontSize: '13px' }}
              />
              <Tooltip title="Copy link">
                <IconButton
                  variant="outlined"
                  color="neutral"
                  onClick={() => void copyToClipboard(url)}
                  data-testid="publish-share-copy"
                >
                  <LinkIcon />
                </IconButton>
              </Tooltip>
            </Box>
            <ShareActions title={title} url={url} markdown={markdown} />

            {result && convertTo && (
              <MakeOfficialPost
                page={result}
                organization={convertTo}
                gate={storedGate}
                disabled={busy || shareBusy}
                onConverted={post => showConverted(convertTo, post)}
              />
            )}

            {reopened && existing && (
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                disabled={busy || shareBusy}
                onClick={() => {
                  setResult(null);
                  setReopened(false);
                  // "Publish as new" picked before the reopen lookup landed: that lookup has since seeded
                  // the earlier page's Explore listing and owner, which a new page must not inherit.
                  if (mode === 'new') changeMode('new');
                  // "Publish as new" mints a different page; the seed effect re-reads the link on the next result.
                  setShareToken(null);
                  setShareExpiresAt(null);
                }}
                sx={{ mt: 2 }}
                data-testid="publish-share-republish"
              >
                Publish new version
              </Button>
            )}

            {/* The /a link only grants access the main link doesn't when the page isn't
                public; still shown once minted so it can be rotated or revoked. */}
            {(!isPublic || shareToken) && (
              <Box
                sx={{ mt: 2, pt: 2, borderTop: '1px solid', borderColor: 'divider' }}
                data-testid="publish-share-token-section"
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
                  <LinkIcon fontSize="small" />
                  <FormLabel sx={{ mb: 0 }} data-testid="publish-share-token-label">
                    {storedGate === null ? 'Private link anyone can open, no sign-in' : 'Private link'}
                  </FormLabel>
                </Box>
                <Typography
                  level="body-xs"
                  textColor="text.tertiary"
                  sx={{ mb: 1 }}
                  data-testid="publish-share-token-hint"
                >
                  {storedGate === undefined
                    ? 'Check the access settings before sharing this private link.'
                    : isPublic
                      ? `This page is public, so the link above already opens for anyone${storedGate ? ` ${GATED_LINK_WHO[storedGate]}` : ''}. Revoke this one if you no longer need it.`
                      : `The link above only opens for ${visibility === 'organization' ? 'your team' : 'you'}. This one opens for anyone you send it to${storedGate ? ` ${GATED_LINK_WHO[storedGate]}` : ', without signing in'}.`}
                </Typography>
                <Typography level="body-xs" sx={{ mb: 0.5 }} data-testid="publish-share-token-expiry-label">
                  {shareToken ? 'Expiry for a regenerated link' : 'Link expiry'}
                </Typography>
                <Select
                  size="sm"
                  value={shareExpiry}
                  onChange={(_, value) => value && setShareExpiry(value)}
                  sx={{ mb: 1, maxWidth: 220 }}
                  aria-label={shareToken ? 'Expiry for a regenerated link' : 'Link expiry'}
                  data-testid="publish-share-token-expiry"
                >
                  {(Object.keys(SHARE_EXPIRY_LABELS) as ShareExpiryChoice[]).map(choice => (
                    <Option key={choice} value={choice} data-testid={`publish-share-token-expiry-${choice}`}>
                      {SHARE_EXPIRY_LABELS[choice]}
                    </Option>
                  ))}
                </Select>
                {shareToken ? (
                  <>
                    <Typography level="body-xs" sx={{ mb: 0.5 }} data-testid="publish-share-token-expires">
                      {shareExpiresAt
                        ? `This link stops working on ${new Date(shareExpiresAt).toLocaleString()}.`
                        : 'This link does not expire.'}
                    </Typography>
                    <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
                      <Input
                        value={toShareTokenUrl(shareToken)}
                        readOnly
                        slotProps={{
                          input: { 'data-testid': 'publish-share-token-url', onFocus: e => e.currentTarget.select() },
                        }}
                        sx={{ flex: 1, fontFamily: 'monospace', fontSize: '13px' }}
                      />
                      <Tooltip title="Copy private link">
                        <IconButton
                          variant="outlined"
                          color="neutral"
                          onClick={() => void copyToClipboard(toShareTokenUrl(shareToken))}
                          data-testid="publish-share-token-copy"
                        >
                          <LinkIcon />
                        </IconButton>
                      </Tooltip>
                    </Box>
                    <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                      <Button
                        size="sm"
                        variant="outlined"
                        color="neutral"
                        loading={shareBusy}
                        onClick={() => void onRegenerateShareToken()}
                        data-testid="publish-share-token-regenerate"
                      >
                        Make a new link and stop the old ones
                      </Button>
                      <Button
                        ref={revokeButtonRef}
                        size="sm"
                        variant="outlined"
                        color="danger"
                        loading={shareBusy}
                        onClick={() => void onRevokeShareToken()}
                        data-testid="publish-share-token-revoke"
                      >
                        Revoke
                      </Button>
                    </Box>
                    <AccessNote
                      access={storedGate === undefined ? 'private' : (storedGate ?? 'public')}
                      data-testid="publish-share-token-warning"
                    >
                      {storedGate === undefined
                        ? 'Access settings are unavailable. Check access before sharing this link.'
                        : storedGate
                          ? `Anyone with this link ${GATED_LINK_WHO[storedGate]} can view.`
                          : 'Anyone with this link can view without signing in.'}
                    </AccessNote>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="outlined"
                    color="neutral"
                    loading={shareBusy}
                    startDecorator={<LinkIcon />}
                    onClick={() => void onCreateShareToken()}
                    data-testid="publish-share-token-create"
                  >
                    {storedGate === null ? 'Create private link anyone can open' : 'Create private link'}
                  </Button>
                )}
                {/* On a non-public page the stored gate lives only on its private links, and the server
                    refuses to revoke the last one while it stands, so the way to clear it is offered here. */}
                {!isPublic && storedGate && (
                  <StoredGateNote
                    kind={storedGate}
                    visibility={visibility}
                    sx={{ mt: 1.5 }}
                    data-testid="publish-share-stored-gate"
                  >
                    {shareToken && (
                      <Typography level="body-xs" sx={{ mt: 0.5 }} data-testid="publish-share-stored-gate-revoke-note">
                        The private link can only be turned off once this gate is cleared.
                      </Typography>
                    )}
                    <Button
                      size="sm"
                      variant="outlined"
                      color="danger"
                      disabled={busy}
                      onClick={() => setConfirmingClear(true)}
                      sx={{ mt: 1 }}
                      data-testid="publish-share-gate-clear"
                    >
                      Clear gate
                    </Button>
                  </StoredGateNote>
                )}
                {storedGate && (
                  <ClearGateConfirmModal
                    open={confirmingClear}
                    onClose={() => setConfirmingClear(false)}
                    onConfirm={clearStoredGate}
                    loading={busy}
                    kind={storedGate}
                  />
                )}
              </Box>
            )}

            {result && isPublic && storedGate === null && (
              <Box sx={{ mt: 2, pt: 2, borderTop: '1px solid', borderColor: 'divider' }}>
                <EmbedAllowlistEditor publicId={result.publicId} shareUrl={url} title={title} isOpenPublic />
              </Box>
            )}

            {officialPostOrg && (
              <Stack direction="row" spacing={1} sx={{ mt: 2 }}>
                <Button
                  size="sm"
                  variant="outlined"
                  color="danger"
                  loading={busy}
                  onClick={() => void unpublishOfficial()}
                  data-testid="publish-share-official-unpublish"
                >
                  Unpublish
                </Button>
                {officialPostOrg.slug && (
                  <Button
                    component="a"
                    href={officialFeedPath(officialPostOrg.slug)}
                    target="_blank"
                    rel="noopener"
                    size="sm"
                    variant="outlined"
                    color="neutral"
                    data-testid="publish-share-official-view-feed"
                  >
                    View feed
                  </Button>
                )}
              </Stack>
            )}
          </>
        )}
      </ModalDialog>
    </Modal>
  );
}

export default PublishShareModal;
