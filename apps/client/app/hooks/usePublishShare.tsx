import React, { useCallback, useRef, useState } from 'react';
import type {
  CommentPolicy,
  ExploreAudience,
  PublishedAs,
  PublishResult,
  PublishScopeTier,
  PublishVisibility,
} from '@bike4mind/common';
import type { ArtifactPublishOpts, LivePublication } from '@client/app/utils/publishApi';
import type { ResolveOfficialPost } from '@client/app/hooks/useOfficialPostLookup';
import { PublishShareModal } from '@client/app/components/common/PublishShareModal';

/** A prior publication of the same artifact, surfaced so the dialog can offer
 *  "update existing vs publish as new". `resolveExisting` returns one (or null). */
export interface ExistingPublication {
  title: string;
  versionsCount?: number;
  slug: string;
  /** Current exposure of the prior publication, carried into an "update" so the default
   *  one-click re-publish can't silently widen visibility or re-enable comments. */
  visibility: PublishVisibility;
  tier?: PublishScopeTier;
  commentPolicy?: CommentPolicy;
  /** Whether the prior publication opted into search-engine listing. Seeds the dialog's
   *  switch, so it must stay in the list endpoint's $project to be non-null in practice. */
  discoverable?: boolean;
  /** Seeds the "Show in Explore" switch. */
  listedInExplore?: boolean;
  /** The same switch on a page published to a team. */
  listedForTeam?: boolean;
  /** The team a personal page is shown to while `listedForTeam` is on. */
  teamOrganizationId?: string;
  /** The gate stored on the page, which an update keeps. Absent when it has none. */
  gateKind?: 'passphrase' | 'domain';
  /** Who the listing is shown to; absent means signed-in people only. */
  exploreAudience?: ExploreAudience;
  /** Only the owner can turn the Explore listing on. */
  ownerId?: string;
  /** Set when the page became an official post of the organization in `scopeId`. */
  publishedAs?: PublishedAs | null;
  scopeId?: string;
}

interface ShareState {
  open: boolean;
  /**
   * Performs the publish with the user-chosen visibility (and, when applicable, the
   * update-vs-new mode + slug to reuse). Null when idle.
   */
  publish: ((visibility: PublishVisibility, opts?: ArtifactPublishOpts) => Promise<PublishResult>) | null;
  title: string;
  markdown?: string;
  defaultVisibility: PublishVisibility;
  resolveExisting?: () => Promise<ExistingPublication | null>;
  resolvePublished?: () => Promise<LivePublication | null>;
  resolveOfficialPost?: ResolveOfficialPost;
  orgOption?: { label: string; hint: string };
  incompleteWarning?: string;
  policySource?: { artifactId?: string; sessionId?: string };
}

interface PublishAndShareOpts {
  /**
   * Performs the publish with the visibility the user selected in the dialog (and the
   * update-vs-new mode when a prior publication is found). NOTHING is published until the
   * user confirms in the dialog, so opening (and closing) the dialog never exposes content.
   */
  publish: (visibility: PublishVisibility, opts?: ArtifactPublishOpts) => Promise<PublishResult>;
  /** Title used for the share text + dialog. */
  title: string;
  /** Optional markdown body, enabling "Copy Markdown" in the share bar. */
  markdown?: string;
  /** Pre-selected visibility in the dialog (default 'public'). Not yet applied. */
  defaultVisibility?: PublishVisibility;
  /**
   * Optional async lookup the dialog runs on open to detect a prior publication of this
   * artifact; when it resolves to one, the dialog offers "update existing" vs "publish as
   * new". Runs only after the dialog opens, so it never publishes anything.
   */
  resolveExisting?: () => Promise<ExistingPublication | null>;
  /**
   * Optional lookup for a source with at most one publication (a chat reply). When it finds one,
   * the dialog opens onto that live page so visibility changes act on it.
   */
  resolvePublished?: () => Promise<LivePublication | null>;
  /** Finds the organization's existing post of the same source, so publishing as it again keeps its settings. */
  resolveOfficialPost?: ResolveOfficialPost;
  /**
   * When set, the dialog offers a "Team" (organization) visibility choice. Pass only when the
   * caller is in an org ("Team") account context and the publish callback can produce an
   * org-scoped page. Omit for personal scope.
   */
  orgOption?: { label: string; hint: string };
  /**
   * Set when the content looks abbreviated/non-functional (see `detectElidedContent`). The
   * dialog shows it and requires an explicit acknowledgement before publishing - a /p/ link
   * can be handed on before anyone notices the artifact's controls are inert.
   */
  incompleteWarning?: string;
  policySource?: { artifactId?: string; sessionId?: string };
  /**
   * Runs when the dialog closes. The dialog can still change the page after `publish` resolves
   * (access gate, visibility), so a caller showing live state refreshes here too.
   */
  onClose?: () => void;
}

/**
 * Publish-and-share helper. `publishAndShare` opens a consent-first dialog: the
 * user picks visibility and confirms, and only THEN is the content published
 * (with that visibility). Returns the trigger + the dialog element. One instance
 * serves many surfaces (reply, fabfile, artifact).
 */
export function usePublishShare() {
  const [state, setState] = useState<ShareState>({
    open: false,
    publish: null,
    title: '',
    defaultVisibility: 'public',
  });

  const onCloseRef = useRef<(() => void) | undefined>(undefined);

  const publishAndShare = useCallback((opts: PublishAndShareOpts) => {
    onCloseRef.current = opts.onClose;
    setState({
      open: true,
      publish: opts.publish,
      title: opts.title,
      markdown: opts.markdown,
      defaultVisibility: opts.defaultVisibility ?? 'public',
      resolveExisting: opts.resolveExisting,
      resolvePublished: opts.resolvePublished,
      resolveOfficialPost: opts.resolveOfficialPost,
      orgOption: opts.orgOption,
      incompleteWarning: opts.incompleteWarning,
      policySource: opts.policySource,
    });
  }, []);

  const close = useCallback(() => {
    setState(s => ({ ...s, open: false }));
    const onClose = onCloseRef.current;
    onCloseRef.current = undefined;
    onClose?.();
  }, []);

  const modal = (
    <PublishShareModal
      open={state.open}
      onClose={close}
      publish={state.publish}
      title={state.title}
      markdown={state.markdown}
      defaultVisibility={state.defaultVisibility}
      resolveExisting={state.resolveExisting}
      resolvePublished={state.resolvePublished}
      resolveOfficialPost={state.resolveOfficialPost}
      orgOption={state.orgOption}
      incompleteWarning={state.incompleteWarning}
      policySource={state.policySource}
    />
  );

  return { publishAndShare, modal };
}
