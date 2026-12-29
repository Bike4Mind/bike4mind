import type { AdminUserListItem } from '@bike4mind/server-utils/app/utils/adminUserProjection';
import React from 'react';
import { Alert, Button, Chip, CircularProgress, Stack, Tooltip, Typography } from '@mui/joy';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import { IUserDocument } from '@bike4mind/common';
import { EntitlementSourceType, useGetUserProductAccess } from '@client/app/hooks/data/entitlements';
import {
  IMPLIED_ENTITLEMENTS,
  applyImpliedEntitlements,
  entitlementsForTags,
} from '@bike4mind/server-utils/lib/entitlements/registry';

interface ProductAccessProps {
  /** The draft user that tag grants are staged into. */
  user: AdminUserListItem;
  onFieldChange: (fieldName: keyof IUserDocument, value: unknown) => void;
}

const SOURCE_LABEL: Record<EntitlementSourceType, string> = {
  tag: 'Tag',
  domain: 'Email domain',
  subscription: 'Subscription',
  organization: 'Organization',
  implied: 'Implied',
  'admin-bypass': 'Super Admin',
  'developer-bypass': 'Developer tag',
};

/**
 * Per-user "why does this person have (or lack) product access" panel - the
 * fix for phantom-access visibility (admin-roles-product-access-redesign
 * M2+M4). Shows every known product entitlement with EVERY contributing
 * source (tag / domain / subscription / organization / implied / bypass), and lets an admin grant or
 * revoke the tag-based grant.
 *
 * Single source of truth for `tags`: grant/revoke stages into the shared
 * `formState.tags` via `onFieldChange` (identical to the Custom Tags control),
 * committed by the card's one "Update" button. Deriving the tag state from the
 * live `user` (formState) prop - NOT a separate immediate mutation - avoids the
 * split-brain where two independent writers to `tags` clobber each other or a
 * pending Role edit. The read-only source chips (domain / subscription /
 * organization / admin- or developer-bypass) come from the server resolver, which reflects
 * SAVED state - those axes are not editable here (domain grant is env/DB config;
 * a subscription is managed in the Subscription section; bypass follows Role).
 * The `implied` chips are recomputed here from the LIVE literal holds (staged
 * tags included) with the same `applyImpliedEntitlements` the server gate runs,
 * so staging a revoke of an implying key's tag updates the implied rows at once.
 */
const ProductAccess: React.FC<ProductAccessProps> = ({ user, onFieldChange }) => {
  const { data, isLoading, error } = useGetUserProductAccess(user.id);
  const currentTags = user.tags ?? [];

  const handleToggleGrant = (grantTag: string, currentlyGranted: boolean) => {
    const nextTags = currentlyGranted
      ? currentTags.filter(tag => tag.toLowerCase() !== grantTag.toLowerCase())
      : // Dedup case-insensitively so a re-grant (or a differently-cased existing tag) can't
        // write a duplicate into the user document.
        currentTags.some(tag => tag.toLowerCase() === grantTag.toLowerCase())
        ? currentTags
        : [...currentTags, grantTag];
    onFieldChange('tags', nextTags);
  };

  if (isLoading) {
    return <CircularProgress size="sm" data-testid="product-access-loading" />;
  }

  if (error) {
    return (
      <Typography level="body-sm" color="danger">
        Failed to load product access
      </Typography>
    );
  }

  if (!data) return null;

  // The tag axis is recomputed from the LIVE formState with the same registry rule the
  // server applies (`entitlementsForTags`): a live tag confers a key either 1:1 by its own
  // name or through a TAG_GRANTS remap. `hasLiveTag` stays scoped to the single comp tag the
  // toggle button writes, so its Grant/Revoke label always matches what a click changes.
  const hasLiveTag = (grantTag: string | undefined) =>
    grantTag ? currentTags.some(tag => tag.toLowerCase() === grantTag.toLowerCase()) : false;
  const liveTagsFor = (key: string) => currentTags.filter(tag => entitlementsForTags([tag]).has(key));
  // Server-reported sources minus the two axes recomputed live here: the tag (from formState)
  // and `implied` (from the live literal holds below).
  const serverSources = (row: (typeof data.entitlements)[number]) =>
    row.sources.filter(source => source.type !== 'tag' && source.type !== 'implied');
  // Implications expand from LITERAL holds only - never a bypass - matching the server resolver.
  const liveLiteralHeld = data.entitlements
    .filter(
      row =>
        liveTagsFor(row.key).length > 0 ||
        serverSources(row).some(source => source.type !== 'admin-bypass' && source.type !== 'developer-bypass')
    )
    .map(row => row.key);
  const liveHeld = new Set(applyImpliedEntitlements(liveLiteralHeld));
  const impliedBy = (key: string): string[] =>
    [...IMPLIED_ENTITLEMENTS]
      .filter(([ifHeld, alsoGrant]) => alsoGrant.includes(key) && liveHeld.has(ifHeld))
      .map(([ifHeld]) => ifHeld);

  return (
    <Stack spacing={1.5} data-testid="product-access-panel">
      {data.entitlements.map(row => {
        // Non-tag sources are server-authoritative (not editable here). The tag axis is
        // derived from the LIVE formState so the button + chip reflect a staged, unsaved
        // grant immediately - the server resolver only refreshes after Save.
        const impliedSources = impliedBy(row.key).map(ifHeld => ({ type: 'implied' as const, detail: ifHeld }));
        const otherSources = [...serverSources(row), ...impliedSources];
        const liveTags = liveTagsFor(row.key);
        const liveTagGranted = hasLiveTag(row.grantTag);
        // The toggle only reads/writes the single comp `grantTag`. Any OTHER live tag that also
        // grants the key (a 1:1 key-name tag, or a second remap) keeps the row held after a
        // revoke, so track them apart to warn - and to explain a hold the button cannot remove.
        const extraTags = row.grantTag
          ? liveTags.filter(tag => tag.toLowerCase() !== row.grantTag!.toLowerCase())
          : liveTags;
        const tagSources = liveTags.map(detail => ({ type: 'tag' as const, detail }));
        const held = tagSources.length > 0 || otherSources.length > 0;
        const displaySources = [...otherSources, ...tagSources];
        const impliedOnly =
          tagSources.length === 0 && impliedSources.length > 0 && otherSources.length === impliedSources.length;

        return (
          <Stack key={row.key} spacing={0.5} sx={{ borderBottom: '1px solid', borderColor: 'divider', pb: 1 }}>
            <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
              <Typography level="body-sm" fontWeight="bold">
                {row.key}
              </Typography>
              <Chip size="sm" variant="soft" color={held ? 'success' : 'neutral'}>
                {held ? 'Held' : 'None'}
              </Chip>
            </Stack>

            {displaySources.length > 0 && (
              <Stack direction="row" spacing={0.5} sx={{ flexWrap: 'wrap', gap: 0.5 }}>
                {displaySources.map((source, i) => {
                  // Two sources of the same type (e.g. two tags granting the key) would share a
                  // testid; disambiguate the repeats so each chip stays individually addressable.
                  const repeat = displaySources.slice(0, i).filter(other => other.type === source.type).length;
                  return (
                    <Tooltip key={`${source.type}-${i}`} title={source.detail}>
                      <Chip
                        size="sm"
                        variant="outlined"
                        color="neutral"
                        data-testid={`product-access-source-${row.key}-${source.type}${repeat ? `-${repeat + 1}` : ''}`}
                      >
                        {SOURCE_LABEL[source.type] ?? source.type}
                      </Chip>
                    </Tooltip>
                  );
                })}
              </Stack>
            )}

            {impliedOnly && (
              <Alert
                size="sm"
                color="neutral"
                variant="soft"
                startDecorator={<InfoOutlinedIcon />}
                data-testid={`product-access-implied-hint-${row.key}`}
              >
                Implied by {impliedSources.map(source => source.detail).join(', ')} - revoke that to remove.
              </Alert>
            )}

            {liveTagGranted && (otherSources.length > 0 || extraTags.length > 0) && (
              <Alert size="sm" color="warning" variant="soft" startDecorator={<InfoOutlinedIcon />}>
                Also granted via{' '}
                {[
                  ...otherSources.map(source => SOURCE_LABEL[source.type] ?? source.type),
                  ...extraTags.map(tag => `tag ${tag}`),
                ].join(', ')}{' '}
                - revoking the {row.grantTag} tag alone will not remove access.
              </Alert>
            )}

            {!liveTagGranted && extraTags.length > 0 && (
              <Alert
                size="sm"
                color="neutral"
                variant="soft"
                startDecorator={<InfoOutlinedIcon />}
                data-testid={`product-access-tag-hint-${row.key}`}
              >
                Held via tag {extraTags.join(', ')}.
              </Alert>
            )}

            {row.grantTag ? (
              <Button
                size="sm"
                variant="outlined"
                color={liveTagGranted ? 'danger' : 'primary'}
                onClick={() => handleToggleGrant(row.grantTag!, liveTagGranted)}
                data-testid={`product-access-toggle-${row.key}`}
                sx={{ alignSelf: 'flex-start' }}
              >
                {liveTagGranted ? `Revoke (${row.grantTag})` : `Grant (${row.grantTag})`}
              </Button>
            ) : (
              !held && (
                <Typography level="body-xs" color="neutral">
                  No tag-based grant for this product - see Subscription section.
                </Typography>
              )
            )}
          </Stack>
        );
      })}
    </Stack>
  );
};

export default ProductAccess;
