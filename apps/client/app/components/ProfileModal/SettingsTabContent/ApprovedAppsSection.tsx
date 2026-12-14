import React from 'react';
import { Box, Button, Chip, Divider, Stack, Typography } from '@mui/joy';
import { toast } from 'sonner';
import {
  useOAuthGrants,
  useRevokeOAuthGrant,
  useSetOAuthGrantSpendCap,
  type OAuthGrant,
} from '@client/app/hooks/data/oauthGrants';
import MonthlySpendCapModal, { formatMonthlySpend } from '@client/app/components/profile/MonthlySpendCapModal';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { toConsentScopes } from '@client/app/routes/oauth/consentScopes';
import { cardSurfaceSx } from '@client/app/components/ProfileModal/settingsStyles';
import { exposureCeilingLabel } from '@client/app/utils/exposureCeilingOptions';

const formatDate = (value: string): string =>
  new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

/**
 * Lists every third-party OAuth client the user has approved and lets them revoke
 * individual grants. MCP connectors come first, under Connected apps, with their host, last use
 * and publish ceiling; the spend cap applies only to other apps' exchange keys. Always rendered
 * (not gated on MFA) so the user can reach it regardless of MFA state.
 */
const ApprovedAppsSection: React.FC = () => {
  const { data: grants, isLoading, isError } = useOAuthGrants();
  const revokeGrant = useRevokeOAuthGrant();
  // Track each in-flight revoke by clientId so rows don't share a single isPending flag.
  const [pendingRevokes, setPendingRevokes] = React.useState<Set<string>>(new Set());
  // While impersonating we would be acting on the real customer's grants; mirror ActiveSessionsSection.
  const impersonating = useAccessToken(s => s.impersonating);
  const setSpendCap = useSetOAuthGrantSpendCap();
  const [grantEditingCap, setGrantEditingCap] = React.useState<OAuthGrant | null>(null);
  const connectors = grants?.filter(grant => grant.kind === 'connector') ?? [];
  const others = grants?.filter(grant => grant.kind !== 'connector') ?? [];

  const handleSaveCap = (monthlySpendCap: number | null) => {
    if (!grantEditingCap) return;
    const { clientId, clientName } = grantEditingCap;
    setSpendCap.mutate(
      { clientId, monthlySpendCap },
      {
        onSuccess: () => {
          toast.success(
            monthlySpendCap === null ? `Spend cap cleared for ${clientName}` : `Spend cap saved for ${clientName}`
          );
          setGrantEditingCap(null);
        },
        onError: () => toast.error(`Could not save the spend cap for ${clientName}`),
      }
    );
  };

  const handleRevoke = (clientId: string, clientName: string) => {
    setPendingRevokes(prev => new Set(prev).add(clientId));
    revokeGrant.mutate(
      { clientId },
      {
        onSuccess: () => toast.success(`Access revoked for ${clientName}`),
        onError: () => toast.error(`Could not revoke access for ${clientName}`),
        onSettled: () =>
          setPendingRevokes(prev => {
            const next = new Set(prev);
            next.delete(clientId);
            return next;
          }),
      }
    );
  };

  return (
    <Box sx={theme => ({ ...cardSurfaceSx(theme) })} data-testid="approved-apps-section">
      {isLoading && <Typography level="body-sm">Loading...</Typography>}

      {isError && !isLoading && !grants && (
        <Typography level="body-sm" color="danger" data-testid="approved-apps-error">
          Could not load approved apps. Please try again later.
        </Typography>
      )}

      {!isLoading && Array.isArray(grants) && !grants.length && (
        <Typography level="body-sm" data-testid="approved-apps-empty">
          No approved apps. Apps you authorize through the consent screen will appear here.
        </Typography>
      )}

      {[connectors, others].map(
        (group, index) =>
          group.length > 0 && (
            <Box key={index} sx={{ '& + &': { mt: 2 } }}>
              {index === 0 && (
                <Typography level="title-sm" sx={{ mb: 1 }}>
                  Connected apps
                </Typography>
              )}
              {index === 1 && connectors.length > 0 && (
                <Typography level="title-sm" sx={{ mb: 1 }}>
                  Other apps
                </Typography>
              )}
              <Stack
                spacing={1}
                divider={<Divider />}
                data-testid={index === 0 ? 'connected-apps-list' : 'approved-apps-list'}
              >
                {group.map(grant => {
                  const scopes = toConsentScopes(grant.scopes);
                  const connector = grant.kind === 'connector';
                  return (
                    <Box
                      key={grant.clientId}
                      sx={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        justifyContent: 'space-between',
                        gap: 2,
                        py: 0.5,
                      }}
                    >
                      <Box sx={{ minWidth: 0 }}>
                        {connector && grant.clientHost ? (
                          <>
                            <Typography
                              level="body-md"
                              fontWeight="md"
                              data-testid={`connected-app-host-${grant.clientId}`}
                            >
                              {grant.clientHost}
                            </Typography>
                            <Typography level="body-sm">{grant.clientName}</Typography>
                          </>
                        ) : (
                          <Typography level="body-md" fontWeight="md">
                            {grant.clientName}
                          </Typography>
                        )}
                        <Typography level="body-xs" sx={{ mb: 0.5 }}>
                          Approved {formatDate(grant.approvedAt)}
                          {connector && (
                            <span data-testid={`connected-app-last-used-${grant.clientId}`}>
                              {' \u00b7 '}
                              {grant.lastUsedAt ? `Last used ${formatDate(grant.lastUsedAt)}` : 'Never used'}
                            </span>
                          )}
                        </Typography>
                        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                          {scopes.map(scope => (
                            <Chip key={scope.id} size="sm" variant="soft" color="neutral" title={scope.id}>
                              {scope.label ?? scope.id}
                            </Chip>
                          ))}
                        </Box>
                        {connector ? (
                          <Typography
                            level="body-xs"
                            sx={{ mt: 0.5 }}
                            data-testid={`connected-app-ceiling-${grant.clientId}`}
                          >
                            Publish ceiling: {exposureCeilingLabel(grant.exposureCeiling ?? 'private')}
                          </Typography>
                        ) : (
                          <Typography
                            level="body-xs"
                            sx={{ mt: 0.5 }}
                            data-testid={`approved-app-spend-${grant.clientId}`}
                          >
                            {formatMonthlySpend(grant.monthSpentCredits ?? 0, grant.monthlySpendCap)}
                            {grant.monthlySpendCap === null && ' \u00b7 no monthly cap'}
                          </Typography>
                        )}
                      </Box>
                      {!impersonating && (
                        <Stack direction="row" spacing={1} sx={{ flexShrink: 0 }}>
                          {!connector && (
                            <Button
                              size="sm"
                              color="neutral"
                              variant="outlined"
                              data-testid={`approved-app-spend-cap-btn-${grant.clientId}`}
                              onClick={() => setGrantEditingCap(grant)}
                            >
                              Spend cap
                            </Button>
                          )}
                          <Button
                            size="sm"
                            color="danger"
                            variant="outlined"
                            sx={{ flexShrink: 0 }}
                            data-testid={`approved-app-revoke-btn-${grant.clientId}`}
                            loading={pendingRevokes.has(grant.clientId)}
                            aria-busy={pendingRevokes.has(grant.clientId) || undefined}
                            onClick={() => handleRevoke(grant.clientId, grant.clientName)}
                          >
                            Revoke
                          </Button>
                        </Stack>
                      )}
                    </Box>
                  );
                })}
              </Stack>
            </Box>
          )
      )}

      <MonthlySpendCapModal
        open={grantEditingCap !== null}
        onClose={() => setGrantEditingCap(null)}
        subjectName={grantEditingCap?.clientName ?? ''}
        currentCap={grantEditingCap?.monthlySpendCap ?? null}
        spentCredits={grantEditingCap?.monthSpentCredits ?? 0}
        saving={setSpendCap.isPending}
        onSave={handleSaveCap}
      />
    </Box>
  );
};

export default ApprovedAppsSection;
