import { useCallback, useEffect, useState } from 'react';
import type { CommentPolicy } from '@bike4mind/common';

/** The stored settings of the organization's existing post, which publishing again would otherwise overwrite. */
export type OfficialPostSettings = { commentPolicy: CommentPolicy; discoverable: boolean };

/** Resolves to null when there is no such post. Must reject, not resolve to null, when the lookup fails. */
export type ResolveOfficialPost = (organizationId: string) => Promise<OfficialPostSettings | null>;

export type OfficialPostLookup =
  { status: 'loading' } | { status: 'failed' } | { status: 'ready'; post: OfficialPostSettings | null };

const LOADING: OfficialPostLookup = { status: 'loading' };
const NO_POST: OfficialPostLookup = { status: 'ready', post: null };

/** Looks up the organization's existing post of what is being shared, once per opening of the share dialog. */
export function useOfficialPostLookup(
  open: boolean,
  organizationId: string | undefined,
  resolve: ResolveOfficialPost | undefined
): { lookup: OfficialPostLookup; retry: () => void } {
  const [lookup, setLookup] = useState<OfficialPostLookup>(LOADING);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(current => current + 1), []);

  useEffect(() => {
    if (!open || !organizationId || !resolve) return;
    let active = true;
    resolve(organizationId).then(
      post => {
        if (active) setLookup({ status: 'ready', post });
      },
      () => {
        if (active) setLookup({ status: 'failed' });
      }
    );
    return () => {
      active = false;
      setLookup(LOADING);
    };
  }, [open, organizationId, resolve, attempt]);

  return { lookup: open && organizationId && resolve ? lookup : NO_POST, retry };
}
