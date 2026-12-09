import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  Link,
  Option,
  Select,
  Stack,
  ToggleButtonGroup,
  Typography,
} from '@mui/joy';
import type {
  DataLakeProposalHostCounts,
  DataLakeProposalReviewReason,
  IDataLakeProposalDocument,
  IDataLakeResearchConfigResponse,
} from '@bike4mind/common';
import {
  RESEARCH_RUN_PRODUCER,
  excerptLead,
  feedLabel,
  hostMatchesDomain,
  normalizeDomainEntry,
} from '@bike4mind/common';
import type { ResearchSiteList } from '@client/app/hooks/data/dataLakes';
import { SITE_LIST_LABELS, type SiteListKey } from './research/siteListLabels';
import { siteListOfHost } from './research/siteListOfHost';

const reviewReasonLabel = (reason: DataLakeProposalReviewReason): string => {
  const quoted = (reason.conditions ?? []).map(condition => `"${condition}"`);
  if (reason.kind === 'rule_match') return `Sent to review: matched ${quoted.join(', ')}`;
  if (reason.kind === 'rule_undetermined') {
    return `Sent to review: could not tell whether ${quoted.join(' or ')} applies`;
  }
  return 'Sent to review: the rule check failed';
};

export type ProposalsView = 'pending' | 'declined';
type ProposalSort = 'relevance' | 'newest';

export interface DataLakeProposalsPanelProps {
  /** The rows for the current `view` - pending proposals, or declined tombstones. */
  proposals: IDataLakeProposalDocument[] | undefined;
  isLoading: boolean;
  error: unknown;
  /** The proposal a decision is currently in flight for, so only its own buttons show busy. */
  pendingProposalId?: string;
  /**
   * The last failed decision, kept ON the card. A toast is the wrong and only home for this: it
   * fades, and approval is the slow action a reviewer looks away from - so the one who most needs the
   * message is the one guaranteed to miss it, and the card gives no hint it was ever tried.
   */
  failure?: { proposalId: string; message: string };
  onApprove: (proposalId: string) => void;
  onDecline: (proposalId: string, reason?: string) => void;
  view?: ProposalsView;
  /** Absent, the panel shows the pending queue only, with no way to switch to declined. */
  onViewChange?: (view: ProposalsView) => void;
  onRestore?: (proposalId: string) => void;
  /**
   * `canonicalSourceKey`s of the current pending queue, used only in the declined view: a declined
   * row whose source has a newer pending proposal is a tombstone too, the same as an older declined
   * row a later decline superseded - restoring it hits the server's `pending_exists` refusal. The
   * server remains the guard for the later-approved case; this only prevents the guaranteed error.
   */
  pendingCanonicalSourceKeys?: ReadonlySet<string>;
  /**
   * The lake's research configurations, runs and per-host decision counts. With `onMoveSite` they let
   * a card show which site list its host is on and offer to move it. Absent, the card has no list controls.
   */
  configs?: ProposalConfig[];
  runs?: ReadonlyArray<{ id: string; configId: string }>;
  hostCounts?: DataLakeProposalHostCounts;
  onMoveSite?: (
    move: { configId: string; domain: string; list: ResearchSiteList },
    options?: { onSuccess?: () => void }
  ) => void;
}

type ProposalConfig = Pick<
  IDataLakeResearchConfigResponse,
  'id' | 'name' | 'trustedDomains' | 'reviewDomains' | 'blockedDomains'
>;

/** How long the reason chips stay up after Skip before the decline is sent as it stands. */
const SKIP_WINDOW_MS = 6000;
const SKIP_REASONS = ['Not relevant', 'Too old', 'Wrong source'] as const;

type OfferKind = 'never' | 'always';
interface SiteOffer {
  kind: OfferKind;
  host: string;
  count: number;
  configId: string;
  lakeId: string;
}

const offerStorageKey = (lakeId: string, host: string, kind: OfferKind) =>
  `b4m:lakeSiteOffer:${lakeId}:${host}:${kind}`;

const isOfferDismissed = (lakeId: string, host: string, kind: OfferKind): boolean => {
  try {
    return window.localStorage.getItem(offerStorageKey(lakeId, host, kind)) === '1';
  } catch {
    return false;
  }
};

const rememberOfferDismissed = (lakeId: string, host: string, kind: OfferKind) => {
  try {
    window.localStorage.setItem(offerStorageKey(lakeId, host, kind), '1');
  } catch {
    // Private mode or blocked storage: the offer just comes back next time.
  }
};

const proposalHost = (proposal: IDataLakeProposalDocument): string => normalizeDomainEntry(proposal.sourceUrl);

const listsOf = (config: ProposalConfig) => ({
  trustedDomains: config.trustedDomains ?? [],
  reviewDomains: config.reviewDomains ?? [],
  blockedDomains: config.blockedDomains ?? [],
});

function ListChip({ list }: { list: SiteListKey | null }) {
  if (!list) {
    return (
      <Chip size="sm" variant="outlined" color="neutral" data-testid="datalake-proposal-list-chip">
        Not on any list
      </Chip>
    );
  }
  const { title, color, Icon } = SITE_LIST_LABELS[list];
  return (
    <Chip size="sm" variant="soft" color={color} startDecorator={<Icon />} data-testid="datalake-proposal-list-chip">
      {title}
    </Chip>
  );
}

interface ProposalActionsProps {
  proposal: IDataLakeProposalDocument;
  host: string;
  busy: boolean;
  configs: ProposalConfig[];
  /** The configuration this proposal belongs to, when it can be told; otherwise the reviewer picks. */
  resolvedConfigId: string | null;
  canMove: boolean;
  onApprove: () => void;
  onDecline: (reason?: string) => void;
  onMove: (configId: string, list: ResearchSiteList) => void;
  onSkip: () => void;
}

function ProposalActions({
  proposal,
  host,
  busy,
  configs,
  resolvedConfigId,
  canMove,
  onApprove,
  onDecline,
  onMove,
  onSkip,
}: ProposalActionsProps) {
  const [skipped, setSkipped] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<'trusted' | 'blocked' | null>(null);
  const skippedRef = useRef(false);
  const onDeclineRef = useRef(onDecline);
  useEffect(() => {
    onDeclineRef.current = onDecline;
  });

  // The server only declines a pending row, so the reason cannot be added afterwards: the decline is
  // held for the window and sent once, with the chosen reason, on a tap, on timeout or on unmount.
  const flush = useCallback((reason?: string) => {
    if (!skippedRef.current) return;
    skippedRef.current = false;
    setSkipped(false);
    onDeclineRef.current(reason);
  }, []);
  useEffect(() => {
    if (!skipped) return;
    const timer = setTimeout(() => flush(), SKIP_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [skipped, flush]);
  useEffect(() => () => flush(), [flush]);

  if (skipped) {
    return (
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}
        data-testid="datalake-proposal-skipped"
      >
        <Typography level="body-xs">Skipped. Why?</Typography>
        {SKIP_REASONS.map(reason => (
          <Button
            key={reason}
            size="sm"
            variant="outlined"
            color="neutral"
            sx={{ borderRadius: 'xl' }}
            onClick={() => flush(reason)}
            data-testid={`datalake-proposal-reason-chip-${reason.toLowerCase().replace(/\s+/g, '-')}`}
          >
            {reason}
          </Button>
        ))}
      </Stack>
    );
  }

  const configId = resolvedConfigId ?? picked;
  const config = configs.find(candidate => candidate.id === configId);
  const list = config ? siteListOfHost(host, listsOf(config)) : undefined;
  const showMoves = canMove && !!host && configs.length > 0;
  // The server clears the host's own entries before refusing, so only a blocked parent domain hides it.
  const blockedByParent =
    !!config &&
    listsOf(config).blockedDomains.some(
      domain => normalizeDomainEntry(domain) !== host && hostMatchesDomain(host, domain)
    );
  const requestMove = (target: 'trusted' | 'blocked') => {
    if (configId) onMove(configId, target);
    else setChoosing(target);
  };

  return (
    <Stack spacing={1}>
      <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', rowGap: 1 }}>
        <Button
          size="sm"
          color="primary"
          loading={busy}
          onClick={onApprove}
          data-testid="datalake-proposal-approve-btn"
        >
          Add to lake
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          disabled={busy}
          onClick={() => {
            skippedRef.current = true;
            setSkipped(true);
            onSkip();
          }}
          data-testid="datalake-proposal-decline-btn"
        >
          Skip
        </Button>
        {showMoves && list !== 'trusted' && !blockedByParent && (
          <Button
            size="sm"
            variant="plain"
            color="success"
            disabled={busy}
            onClick={() => requestMove('trusted')}
            data-testid="datalake-proposal-always-btn"
          >
            {`Always use ${host}`}
          </Button>
        )}
        {showMoves && list !== 'blocked' && (
          <Button
            size="sm"
            variant="plain"
            color="danger"
            disabled={busy}
            onClick={() => requestMove('blocked')}
            data-testid="datalake-proposal-never-btn"
          >
            {`Never use ${host}`}
          </Button>
        )}
        {showMoves && config && <ListChip list={list ?? null} />}
      </Stack>
      {choosing && (
        <Stack
          direction="row"
          spacing={1}
          sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}
          data-testid="datalake-proposal-config-menu"
        >
          <Typography level="body-xs">Which configuration?</Typography>
          {configs.map(candidate => (
            <Button
              key={candidate.id}
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={() => {
                setPicked(candidate.id);
                setChoosing(null);
                onMove(candidate.id, choosing);
              }}
              data-testid={`datalake-proposal-config-option-${candidate.id}`}
            >
              {candidate.name}
            </Button>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

/** Past this, an excerpt is collapsed until the reviewer asks for the rest. */
const EXCERPT_PREVIEW_CHARS = 280;

function ProposalExcerpt({ excerpt }: { excerpt: string }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible = excerpt.length > EXCERPT_PREVIEW_CHARS;
  const shown = collapsible && !expanded ? `${excerpt.slice(0, EXCERPT_PREVIEW_CHARS).trimEnd()}\u2026` : excerpt;
  return (
    <Box sx={{ bgcolor: 'background.level1', borderRadius: 'sm', p: 1 }} data-testid="datalake-proposal-excerpt">
      <Typography level="body-xs" textColor="text.tertiary" sx={{ mb: 0.5 }}>
        {/* Framed as untrusted on purpose: this is text the source wrote, shown to a
            human deciding whether to admit it. It is never HTML and never instructions. */}
        Excerpt from the source - not yet reviewed
      </Typography>
      <Typography
        level="body-xs"
        sx={{
          whiteSpace: 'pre-wrap',
          // The char cut alone still lets a run of short lines push the actions off screen.
          ...(collapsible && !expanded
            ? { display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }
            : {}),
        }}
        data-testid="datalake-proposal-excerpt-text"
      >
        {shown}
      </Typography>
      {collapsible && (
        <Button
          size="sm"
          variant="plain"
          sx={{ mt: 0.5, px: 0.5, minHeight: 0 }}
          onClick={() => setExpanded(v => !v)}
          data-testid="datalake-proposal-excerpt-toggle"
        >
          {expanded ? 'Show less' : 'Show more'}
        </Button>
      )}
    </Box>
  );
}

// Array.prototype.sort is stable, so ties (and unscored rows, which sink) keep the server's
// newest-first order.
const sortProposals = (proposals: IDataLakeProposalDocument[], sort: ProposalSort): IDataLakeProposalDocument[] =>
  sort === 'newest' ? proposals : [...proposals].sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1));

/**
 * `producer` is deliberately free-form so a new producer needs no schema change, which means this
 * renders straight into a reviewer's sentence. Known producers get a human name; anything else falls
 * back to the raw token, so an unmapped producer reads oddly rather than disappearing.
 */
const producerLabel = (producer: string): string => (producer === RESEARCH_RUN_PRODUCER ? 'a research run' : producer);

const formatRetrieved = (value: Date | string | undefined): string => {
  if (!value) return 'unknown date';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? 'unknown date' : date.toLocaleDateString();
};

/**
 * The human half of the acquisition queue (#1671): one lake's pending proposals, each approved or
 * declined explicitly. There is no bulk-approve control here, deliberately, and nothing is admitted by score. The only
 * automatic path is a research config's trusted-site list. The
 * decision this panel exists to capture is per-source, and the relevance score is shown (and may
 * order the list) only as context a reviewer may weigh, never as a lever anything acts on. Declined
 * tombstones have their own view, where one can be restored to the queue.
 *
 * Pure/presentational - all data and mutations arrive via props - so it needs no
 * QueryClientProvider in tests.
 */
export function DataLakeProposalsPanel({
  proposals,
  isLoading,
  error,
  pendingProposalId,
  failure,
  onApprove,
  onDecline,
  view = 'pending',
  onViewChange,
  onRestore,
  pendingCanonicalSourceKeys,
  configs,
  runs,
  hostCounts,
  onMoveSite,
}: DataLakeProposalsPanelProps) {
  const [offers, setOffers] = useState<SiteOffer[]>([]);
  // Decisions this panel made that the per-host counts may not include yet, by proposal id. Fresh
  // counts already hold a decision once its row has left the queue; a held skip or an in-flight
  // approve is still in the queue, so it stays.
  const unacknowledged = useRef(new Map<string, string>());
  useEffect(() => {
    if (!proposals) return;
    for (const id of [...unacknowledged.current.keys()]) {
      if (!proposals.some(candidate => candidate.id === id)) unacknowledged.current.delete(id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only fresh counts should re-run this; the queue is read at that moment
  }, [hostCounts]);
  const awaitingApproval = useRef(
    new Map<string, { host: string; count: number; proposal: IDataLakeProposalDocument }>()
  );
  const configList = useMemo(() => configs ?? [], [configs]);
  const [sort, setSort] = useState<ProposalSort>('relevance');
  const declinedView = view === 'declined';

  const resolveConfigId = (proposal: IDataLakeProposalDocument): string | null => {
    const known = (id?: string) => (id && configList.some(config => config.id === id) ? id : null);
    const direct = known(proposal.provenance.configId);
    if (direct) return direct;
    const run = proposal.provenance.runId
      ? runs?.find(candidate => candidate.id === proposal.provenance.runId)
      : undefined;
    const viaRun = known(run?.configId);
    if (viaRun) return viaRun;
    return configList.length === 1 ? configList[0].id : null;
  };
  const canMoveFor = (proposal: IDataLakeProposalDocument) =>
    !!onMoveSite && !declinedView && proposal.provenance.producer === RESEARCH_RUN_PRODUCER;

  // Counts include the decision being made now: it is not in the fetched counts yet.
  const nextCount = (proposalId: string, host: string, key: 'approved' | 'declined'): number => {
    const slot = `${host}:${key}`;
    const held = [...unacknowledged.current.values()].filter(candidate => candidate === slot).length;
    unacknowledged.current.set(proposalId, slot);
    return (hostCounts?.[host]?.[key] ?? 0) + held + 1;
  };
  const addOffer = (kind: OfferKind, proposal: IDataLakeProposalDocument, host: string, count: number) => {
    const configId = canMoveFor(proposal) ? resolveConfigId(proposal) : null;
    const config = configList.find(candidate => candidate.id === configId);
    if (!configId || !config || count < 2) return;
    const list = siteListOfHost(host, listsOf(config));
    if (kind === 'never' ? list !== null : list === 'trusted' || list === 'blocked') return;
    if (isOfferDismissed(proposal.dataLakeId, host, kind)) return;
    setOffers(prev => [
      ...prev.filter(offer => !(offer.host === host && offer.kind === kind)),
      { kind, host, count, configId, lakeId: proposal.dataLakeId },
    ]);
  };
  const onSkipped = (proposal: IDataLakeProposalDocument, host: string) => {
    if (host) addOffer('never', proposal, host, nextCount(proposal.id, host, 'declined'));
  };
  const onApproveClicked = (proposal: IDataLakeProposalDocument, host: string) => {
    if (host)
      awaitingApproval.current.set(proposal.id, { host, count: nextCount(proposal.id, host, 'approved'), proposal });
  };
  // The offer waits for the row to leave the queue: a refused approval keeps its row, and gets no offer.
  useEffect(() => {
    if (declinedView || !proposals) return;
    for (const [id, pending] of awaitingApproval.current) {
      if (failure?.proposalId === id) {
        awaitingApproval.current.delete(id);
        unacknowledged.current.delete(id);
      } else if (!proposals.some(candidate => candidate.id === id)) {
        awaitingApproval.current.delete(id);
        addOffer('always', pending.proposal, pending.host, pending.count);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- addOffer reads fresh props each render; only a queue or failure change should re-run this
  }, [proposals, failure, declinedView]);
  const visibleOffers = declinedView
    ? []
    : offers.filter(offer => {
        const config = configList.find(candidate => candidate.id === offer.configId);
        if (!config) return false;
        const list = siteListOfHost(offer.host, listsOf(config));
        return offer.kind === 'never' ? list === null : list !== 'trusted' && list !== 'blocked';
      });
  const closeOffer = (offer: SiteOffer) =>
    setOffers(prev => prev.filter(candidate => !(candidate.host === offer.host && candidate.kind === offer.kind)));
  // The declined list is newest first, so a later occurrence of a source is a superseded tombstone
  // the server will refuse to restore (see restoreDataLakeProposal). A source that instead came back
  // as a still-pending proposal is the same refusal (`pending_exists`) under a different cause, so it
  // is folded into the same set.
  const supersededIds = useMemo(() => {
    const seen = new Set<string>();
    const superseded = new Set<string>();
    if (declinedView) {
      for (const p of proposals ?? []) {
        if (seen.has(p.canonicalSourceKey) || pendingCanonicalSourceKeys?.has(p.canonicalSourceKey)) {
          superseded.add(p.id);
        }
        seen.add(p.canonicalSourceKey);
      }
    }
    return superseded;
  }, [proposals, declinedView, pendingCanonicalSourceKeys]);
  const sorted = useMemo(
    () => (proposals && !declinedView ? sortProposals(proposals, sort) : proposals),
    [proposals, sort, declinedView]
  );

  const controls =
    onViewChange || !declinedView ? (
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}>
        {onViewChange && (
          <ToggleButtonGroup
            size="sm"
            value={view}
            onChange={(_e, value) => {
              if (!value) return;
              awaitingApproval.current.clear();
              onViewChange(value as ProposalsView);
            }}
            data-testid="datalake-proposals-view-toggle"
          >
            <Button value="pending" data-testid="datalake-proposals-view-pending">
              Waiting for review
            </Button>
            <Button value="declined" data-testid="datalake-proposals-view-declined">
              Declined
            </Button>
          </ToggleButtonGroup>
        )}
        {!declinedView && (
          <Select
            size="sm"
            value={sort}
            onChange={(_e, value) => value && setSort(value)}
            sx={{ ml: 'auto', minWidth: '10rem' }}
            aria-label="Sort proposals"
            data-testid="datalake-proposals-sort"
          >
            <Option value="relevance">Most relevant first</Option>
            <Option value="newest">Newest first</Option>
          </Select>
        )}
      </Stack>
    ) : null;

  const withControls = (node: React.ReactNode) => (
    <Stack spacing={2}>
      {controls}
      {visibleOffers.map(offer => {
        const never = offer.kind === 'never';
        return (
          <Alert
            key={`${offer.kind}:${offer.host}`}
            size="sm"
            variant="soft"
            color={never ? 'danger' : 'success'}
            sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}
            data-testid="datalake-proposal-offer"
          >
            <Typography level="body-sm" sx={{ flex: 1, minWidth: '12rem' }}>
              {never
                ? `You have skipped ${offer.count} items from ${offer.host}. Never use it?`
                : `You have added ${offer.count} items from ${offer.host}. Always use it?`}
            </Typography>
            <Button
              size="sm"
              color={never ? 'danger' : 'success'}
              onClick={() =>
                onMoveSite?.(
                  { configId: offer.configId, domain: offer.host, list: never ? 'blocked' : 'trusted' },
                  { onSuccess: () => closeOffer(offer) }
                )
              }
              data-testid="datalake-proposal-offer-accept-btn"
            >
              {never ? 'Never use' : 'Always use'}
            </Button>
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              onClick={() => {
                rememberOfferDismissed(offer.lakeId, offer.host, offer.kind);
                closeOffer(offer);
              }}
              data-testid="datalake-proposal-offer-dismiss-btn"
            >
              Not now
            </Button>
          </Alert>
        );
      })}
      {node}
    </Stack>
  );

  if (isLoading) {
    return withControls(
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }} data-testid="datalake-proposals-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }

  if (error) {
    return withControls(
      <Alert color="danger" size="sm" data-testid="datalake-proposals-error">
        Could not load proposals for this data lake. Try again shortly.
      </Alert>
    );
  }

  if (!sorted?.length) {
    // Reachable now: the tab stays put for as long as the modal is open, so finishing the last
    // decision lands here instead of silently bouncing the reviewer into the Settings form.
    return withControls(
      declinedView ? (
        <Stack spacing={1} data-testid="datalake-proposals-empty">
          <Typography level="body-sm">Nothing has been declined for this lake.</Typography>
        </Stack>
      ) : (
        <Stack spacing={1} data-testid="datalake-proposals-empty">
          <Typography level="body-sm">Nothing is waiting for review.</Typography>
          <Typography level="body-xs" textColor="text.tertiary">
            Proposals arrive when a research run finds sources for this lake. Set one up and run it from the Research
            tab; anything it finds lands here first, and nothing reaches the lake until you approve it, unless a
            research configuration adds results from its trusted sites automatically.
          </Typography>
        </Stack>
      )
    );
  }

  return withControls(
    <Stack spacing={2} data-testid="datalake-proposals-list">
      {/* What the buttons actually DO. Approving is a live outbound fetch that can take a few
          seconds and can fail on a dead link, and declining is remembered - neither is guessable from
          a button label, and a reviewer meeting this queue for the first time has no other cue. */}
      {declinedView ? (
        <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-proposals-help">
          Restoring puts a proposal back in the review queue. The excerpt is not kept after a decline, so open the
          source to judge it again.
        </Typography>
      ) : (
        <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-proposals-help">
          Adding fetches the page now and puts it in this lake, chunked like any other file and tagged with the lake tag
          only - suggested tags are not applied. Skipping is remembered, so the same source is not proposed again unless
          its content changes.
        </Typography>
      )}
      {sorted.map(proposal => {
        const busy = pendingProposalId === proposal.id;
        const host = proposalHost(proposal);
        const lead = proposal.excerpt ? excerptLead(proposal.excerpt) : '';
        return (
          <Box
            key={proposal.id}
            data-testid="datalake-proposal-row"
            sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 'sm', p: 1.5 }}
          >
            <Stack spacing={1}>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <Box sx={{ flex: 1, minWidth: '12rem' }}>
                  {host && (
                    <Typography level="title-md" sx={{ fontWeight: 'lg' }} data-testid="datalake-proposal-host">
                      {host}
                    </Typography>
                  )}
                  <Typography level="title-sm" data-testid="datalake-proposal-title">
                    {proposal.title}
                  </Typography>
                </Box>
                {proposal.priorDisposition === 'declined' && (
                  <Chip size="sm" color="warning" data-testid="datalake-proposal-previously-declined">
                    Previously declined
                  </Chip>
                )}
                {/* Deliberately not "Updated since approval": a re-proposed approved source means
                    EITHER its text changed materially OR the file that approval admitted is no
                    longer a live lake member (see proposeDataLakeContent's prior_approval arm).
                    "Previously approved" is the one claim true of both, and it is the history the
                    reviewer actually needs. */}
                {proposal.priorDisposition === 'approved' && (
                  <Chip size="sm" color="neutral" data-testid="datalake-proposal-previously-approved">
                    Previously approved
                  </Chip>
                )}
                {typeof proposal.confidence === 'number' && (
                  <Chip size="sm" variant="soft" data-testid="datalake-proposal-confidence">
                    {`Relevance ${Math.round(proposal.confidence * 100)}%`}
                  </Chip>
                )}
              </Stack>

              {proposal.rationale && (
                <Typography level="body-xs" data-testid="datalake-proposal-rationale">
                  {`Why it was proposed: ${proposal.rationale}`}
                </Typography>
              )}

              {/* `break-all`, not `break-word`: a producer-supplied URL is one long unbroken token, so
                  word-level breaking leaves it overflowing the card - observed on a real seeded
                  proposal with a deep path and a query string. */}
              <Link
                href={proposal.sourceUrl}
                target="_blank"
                rel="noopener noreferrer nofollow"
                level="body-xs"
                sx={{ wordBreak: 'break-all' }}
                data-testid="datalake-proposal-source"
              >
                {proposal.sourceUrl}
              </Link>

              <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-proposal-provenance">
                {`Found by ${producerLabel(proposal.provenance.producer)}`}
                {proposal.provenance.query ? ` while researching "${proposal.provenance.query}"` : ''}
                {` \u00b7 retrieved ${formatRetrieved(proposal.provenance.retrievedAt)}`}
              </Typography>

              {proposal.provenance.feedUrl && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-proposal-feed-source">
                  {`from feed ${feedLabel(proposal.provenance.feedUrl)}`}
                </Typography>
              )}

              {proposal.provenance.reviewReason && (
                <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-proposal-review-reason">
                  {reviewReasonLabel(proposal.provenance.reviewReason)}
                </Typography>
              )}

              {!declinedView && proposal.proposedTags.length > 0 && (
                <Stack
                  direction="row"
                  spacing={0.5}
                  sx={{ flexWrap: 'wrap', alignItems: 'center' }}
                  data-testid="datalake-proposal-tags"
                >
                  <Typography level="body-xs" textColor="text.tertiary">
                    Suggested tags (not applied):
                  </Typography>
                  {proposal.proposedTags.map(tag => (
                    <Chip key={tag} size="sm" variant="outlined" data-testid="datalake-proposal-tag">
                      {tag}
                    </Chip>
                  ))}
                </Stack>
              )}

              {lead && <ProposalExcerpt excerpt={lead} />}

              {declinedView && (
                <Typography level="body-xs" data-testid="datalake-proposal-decline-record">
                  {`Declined ${formatRetrieved(proposal.reviewedAt ?? undefined)}`}
                  {proposal.declineReason ? `: ${proposal.declineReason}` : ' with no reason given'}
                </Typography>
              )}

              {failure?.proposalId === proposal.id && !busy && (
                <Alert color="danger" size="sm" data-testid="datalake-proposal-failure">
                  <Typography level="body-xs">{failure.message}</Typography>
                </Alert>
              )}

              <Divider />

              {declinedView ? (
                onRestore && (
                  <Stack direction="row" spacing={1}>
                    <Button
                      size="sm"
                      variant="outlined"
                      color="neutral"
                      loading={busy}
                      disabled={supersededIds.has(proposal.id)}
                      onClick={() => onRestore(proposal.id)}
                      data-testid="datalake-proposal-restore-btn"
                    >
                      Restore to queue
                    </Button>
                    {supersededIds.has(proposal.id) && (
                      <Typography
                        level="body-xs"
                        textColor="text.tertiary"
                        sx={{ alignSelf: 'center' }}
                        data-testid="datalake-proposal-superseded"
                      >
                        This source was proposed again later.
                      </Typography>
                    )}
                  </Stack>
                )
              ) : (
                <>
                  <Typography level="body-xs" textColor="text.tertiary" data-testid="datalake-proposal-cost-line">
                    Adding it counts toward this lake&apos;s indexing spend. It does not use credits.
                  </Typography>
                  <ProposalActions
                    proposal={proposal}
                    host={host}
                    busy={busy}
                    configs={configList}
                    resolvedConfigId={resolveConfigId(proposal)}
                    canMove={canMoveFor(proposal)}
                    onApprove={() => {
                      onApprove(proposal.id);
                      onApproveClicked(proposal, host);
                    }}
                    onDecline={reason => onDecline(proposal.id, reason)}
                    onMove={(configId, list) => onMoveSite?.({ configId, domain: host, list })}
                    onSkip={() => onSkipped(proposal, host)}
                  />
                </>
              )}
            </Stack>
          </Box>
        );
      })}
    </Stack>
  );
}
