import { PUBLISH_LIMITS } from '@bike4mind/common';

const MB = 1024 * 1024;

/** The rules a Live Artifact publish must meet, served as b4m://docs/publish-rules. ASCII only. */
export const PUBLISH_RULES = `# Publishing Live Artifacts

## Pages and addresses
- A page lives at /p/<u|pj|o>/<scope id>/<slug>. Tier user is yours; project and organization pages need scope_id.
- slug: 3-64 characters, lowercase kebab-case (a-z, 0-9, single hyphens). Omitted, it is made from the title.
- tier, scope_id and slug are fixed once published. Publish a new page to move one.
- A first publish never replaces a page: an address any live page already has, yours or a colleague's, is refused.
  Pass that page as page to republish it, or choose another slug.

## Files
- At most ${PUBLISH_LIMITS.maxFiles} files, ${PUBLISH_LIMITS.maxFileBytes / MB} MB per file and ${PUBLISH_LIMITS.maxBundleBytes / MB} MB per page.
- index.html is the entry point; it and every page file pass the publish validator, whose violations name file and line.
- Large bundles: call stage_live_artifact_upload, PUT each file with the curl lines it returns, then
  publish_live_artifact with staged_upload_id.

## Republishing
- A republish names the page and sends only what changed. Every current file it does not send is kept by SHA-256,
  and the upload pins the current index.html hash (base_sha256_index).
- If the page changed in the meantime, the publish answers 409. Run the call again to rebuild from the new version.
- Small changes: publish_live_artifact with edits. Each old_text must occur exactly once in the current file.
- A page published from a chat artifact cannot take edits: change the artifact and republish it with artifact_id
  (your own user-tier pages only), or replace its files with files. Republishing it with files or a staged upload
  unlinks it from the artifact, so artifact_id no longer republishes it.
- update_live_artifact with restore_version brings back an earlier index.html.

## Visibility, gates and confirmation
- A first publish is private unless you say otherwise. Widen afterwards with update_live_artifact.
- Your key may have an exposure ceiling. A publish, change or share link above it is not applied: the tool answers
  needs_confirmation with a confirm_url. The page owner opens it and approves; wait_for_job reports the outcome.
- Every unpublish needs the owner's confirmation.
- An access gate is enforced only on a public page or through a share link. Set visibility public, create a share
  link, or clear the gate (access_gate: null).
- Embed origins need visibility public and no access gate.
- An organization may block public links, or sharing outside the organization.

## Share links
- manage_live_artifact_share_link create returns the link's URL once. Store it; list shows only a token hint.
- The last link of a gated, non-public page cannot be revoked while the gate stands.
`;
