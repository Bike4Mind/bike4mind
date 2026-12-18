import { useMemo, useState } from 'react';
import {
  reviewProposalFailureMessage,
  useDataLakeProposals,
  useLakeProposalHostCounts,
  useMoveResearchSite,
  useReviewDataLakeProposal,
} from '@client/app/hooks/data/dataLakes';
import type { DataLakeProposalsPanelProps, ProposalsView } from '../DataLakeProposalsPanel';
import type { LakeResearchData } from './useLakeResearchData';

/**
 * The review queue behind `DataLakeProposalsPanel`, shared by the settings modal and the lake page.
 * Pending and declined load whenever the caller can manage the lake (the tab label counts them and
 * a fully declined queue still needs its tab); host counts load only while the panel is `active`.
 * The research data comes in from `useLakeResearchData`, so one hook owns each query.
 */
export function useLakeProposalsPanelProps({
  lakeId,
  canManage,
  active,
  research,
}: {
  lakeId: string | null;
  canManage: boolean;
  active: boolean;
  research: LakeResearchData;
}) {
  const proposals = useDataLakeProposals(lakeId, 'pending', { enabled: canManage });
  const declinedProposals = useDataLakeProposals(lakeId, 'declined', { enabled: canManage });
  // Keyed by lake, so switching lakes lands on the pending queue again rather than carrying over
  // whichever view was open on the previous lake.
  const [viewFor, setViewFor] = useState<{ lakeId: string; view: ProposalsView } | null>(null);
  const view: ProposalsView = viewFor && viewFor.lakeId === lakeId ? viewFor.view : 'pending';
  const shown = view === 'declined' ? declinedProposals : proposals;
  const reviewProposal = useReviewDataLakeProposal(lakeId ?? '');
  // Always derived from the pending fetch (not gated on the declined view being open), so a declined
  // row superseded by a still-pending proposal for the same source reads as superseded at once.
  const pendingCanonicalSourceKeys = useMemo(
    () => new Set((proposals.data ?? []).map(p => p.canonicalSourceKey)),
    [proposals.data]
  );
  const hostCounts = useLakeProposalHostCounts(lakeId, { enabled: canManage && active });
  const moveResearchSite = useMoveResearchSite(lakeId ?? '');

  const panelProps: DataLakeProposalsPanelProps = {
    view,
    onViewChange: next => {
      if (lakeId) setViewFor({ lakeId, view: next });
    },
    proposals: shown.data,
    isLoading: shown.isLoading,
    error: shown.isForbidden ? null : shown.error,
    pendingProposalId: reviewProposal.isPending ? reviewProposal.variables?.proposalId : undefined,
    // Survives the toast: which source failed, and why, stays on its own card until the next attempt.
    failure:
      reviewProposal.isError && reviewProposal.variables?.proposalId
        ? {
            proposalId: reviewProposal.variables.proposalId,
            message: reviewProposalFailureMessage(reviewProposal.error),
          }
        : undefined,
    onApprove: proposalId => reviewProposal.mutate({ proposalId, decision: 'approve' }),
    onDecline: (proposalId, reason) => reviewProposal.mutate({ proposalId, decision: 'decline', reason }),
    onRestore: proposalId => reviewProposal.mutate({ proposalId, decision: 'restore' }),
    pendingCanonicalSourceKeys,
    configs: research.researchConfigs.data,
    runs: research.researchRuns.data,
    hostCounts: hostCounts.data,
    onMoveSite: (move, options) => moveResearchSite.mutate(move, options),
  };

  return { proposals, declinedProposals, panelProps };
}
