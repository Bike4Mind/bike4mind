import { useCallback, useMemo, useState } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { useUser } from '@client/app/contexts/UserContext';
import { useWorkingOrganization, type UserOrganization } from './useWorkingOrganization';

type LastTeamPublishStore = {
  /** User id -> the organization they last published a Team page to from this browser. */
  organizationByUser: Record<string, string>;
  remember: (userId: string, organizationId: string) => void;
};

export const useLastTeamPublish = create<LastTeamPublishStore>()(
  persist(
    set => ({
      organizationByUser: {},
      remember: (userId, organizationId) =>
        set(state => ({ organizationByUser: { ...state.organizationByUser, [userId]: organizationId } })),
    }),
    { name: 'last-team-publish-organization' }
  )
);

/**
 * `none`: the user is in no organization. `not_member`: the item belongs to one they are not in.
 * `ready`: `organization` is the target, or null until they pick one.
 */
export type TeamPublishStatus = 'none' | 'loading' | 'failed' | 'not_member' | 'ready';

export type TeamPublishTarget = {
  status: TeamPublishStatus;
  organizations: UserOrganization[];
  organization: UserOrganization | null;
  /** False when the item's own organization, or the user's only one, settles it. */
  canPick: boolean;
  pick: (organizationId: string) => void;
  /** Call after a successful publish: prefills the picker next time nothing else settles it. */
  rememberPublished: () => void;
  /** Forgets the pick and reloads the list, after the server refused the target. */
  reload: () => void;
};

/**
 * Where the share dialog publishes a Team page: the page's or content's own organization (fixed), else the
 * user's pick, else the working organization, else the one they last published to. Changes neither the
 * selected account nor who pays.
 */
export function useTeamPublishTarget({
  open,
  pageOrgId,
  contentOrgId,
  contentPending,
  contentFailed = false,
}: {
  open: boolean;
  /** The organization of the Team page being updated or shown. */
  pageOrgId?: string | null;
  /** The organization the content itself belongs to. */
  contentOrgId?: string | null;
  contentPending: boolean;
  /** The content's organization could not be read, so no other may be offered. */
  contentFailed?: boolean;
}): TeamPublishTarget {
  const userId = useUser(state => state.currentUser?.id);
  const lastPublished = useLastTeamPublish(state => (userId ? state.organizationByUser[userId] : undefined));
  const remember = useLastTeamPublish(state => state.remember);
  const [picked, setPicked] = useState<string | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    setPicked(null);
  }

  const owningOrgId = pageOrgId ?? contentOrgId;
  const {
    organizations,
    working,
    organization: resolved,
    isLoading,
    isError,
    refetch,
  } = useWorkingOrganization(owningOrgId, { enabled: open });

  const target = useMemo<Pick<TeamPublishTarget, 'status' | 'organization' | 'canPick'>>(() => {
    const unsettled = { organization: null, canPick: false };
    if (isLoading) return { status: 'loading', ...unsettled };
    if (isError) return { status: 'failed', ...unsettled };
    if (!organizations.length && !pageOrgId) return { status: 'none', ...unsettled };
    if (contentPending && !pageOrgId) return { status: 'loading', ...unsettled };
    if (contentFailed && !pageOrgId) return { status: 'failed', ...unsettled };
    if (working.status === 'not_member') return { status: 'not_member', ...unsettled };
    const memberOrg = (id?: string | null) => organizations.find(candidate => candidate.id === id);
    const canPick = !owningOrgId && organizations.length > 1;
    const organization = (canPick && memberOrg(picked)) || resolved || memberOrg(lastPublished) || null;
    return { status: 'ready', organization, canPick };
  }, [
    isLoading,
    isError,
    organizations,
    pageOrgId,
    contentPending,
    contentFailed,
    working.status,
    owningOrgId,
    picked,
    resolved,
    lastPublished,
  ]);

  const publishedOrgId = target.canPick ? target.organization?.id : undefined;
  const rememberPublished = useCallback(() => {
    if (userId && publishedOrgId) remember(userId, publishedOrgId);
  }, [userId, publishedOrgId, remember]);
  const reload = useCallback(() => {
    setPicked(null);
    void refetch();
  }, [refetch]);

  return { ...target, organizations, pick: setPicked, rememberPublished, reload };
}
