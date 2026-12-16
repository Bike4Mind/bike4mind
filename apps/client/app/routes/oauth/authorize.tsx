/**
 * /oauth/authorize
 *
 * B4M OAuth 2.0 Authorization endpoint (browser-facing).
 *
 * Flow:
 * 1. An external app (see docs-site/docs/developers/building-on-b4m.md) redirects the user here with PKCE params.
 * 2. If the user is already logged in -> generate auth code -> redirect back to the product.
 *    - First-party clients (and relying-party clients with a remembered consent) redirect
 *      silently. A relying-party client with no covering grant gets an Allow/Deny consent screen
 *      first; only Allow mints the code.
 *    - An MCP connector always gets the consent screen: its host first, then the name it gives
 *      itself, the scopes split into new and already allowed, and an exposure ceiling picker.
 *      Credit-spending scopes it asks for are unchecked opt-ins; ticking one asks for the grant's
 *      monthly spend cap (server side: server/auth/mcpConnector/authorize.ts).
 * 3. If the user is NOT logged in -> send to /login with this URL as `redirectTo`.
 *    - `screen_hint=signup` sends them to /register instead, with the same `redirectTo`.
 *    - Email/password login reads `redirectTo` from the URL and returns here.
 *    - Social/SSO login leaves the SPA, so MultiStepLogin appends `redirectTo`
 *      to the provider URL; it round-trips through the IdP state/RelayState
 *      param and the callback re-attaches it to /auth/success, which brings the
 *      user back here. (Without it the user lands on /new - the OAuth code is
 *      never issued - which only bites users without an existing B4M session.)
 */

import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearch, Link } from '@tanstack/react-router';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import {
  Alert,
  CircularProgress,
  Box,
  Typography,
  Button,
  List,
  ListItem,
  Sheet,
  FormControl,
  FormLabel,
  Radio,
  RadioGroup,
  Checkbox,
  Input,
  FormHelperText,
} from '@mui/joy';
import type { ApiKeyExposureCeiling } from '@bike4mind/common';
import useGetLogo from '@client/app/hooks/useGetLogo';
import { EXPOSURE_CEILING_OPTIONS } from '@client/app/utils/exposureCeilingOptions';
import { parseMonthlySpendCap } from '@client/app/utils/monthlySpendCap';
import { toConsentScopes } from './consentScopes';

interface ConsentInfo {
  clientName: string;
  scopes: string[];
  /** RFC 9207 issuer, echoed on the denial redirect too. */
  iss?: string;
  /** MCP connectors only: the host its client_id lives on, or a registered app's redirect host, shown ahead of its name. */
  clientHost?: string | null;
  /** MCP connectors only: scopes an earlier consent already allowed. */
  grantedScopes?: string[];
  /** MCP connectors only: the ceilings this account may pick; absent for any other client. */
  ceilingOptions?: ApiKeyExposureCeiling[];
  /** MCP connectors only: false for a self-registered app whose redirect address is not on the allowlist. */
  clientVerified?: boolean;
  /** MCP connectors only: scopes an unverified app asked for and will not get. */
  withheldScopes?: string[];
  /** MCP connectors only: requested credit-spending scopes the grant does not hold yet, each an opt-in. */
  spendingScopes?: string[];
}

/** One permission row. An unmapped scope shows its raw id as the heading: never fewer permissions than granted. */
const ScopeList = ({ scopes, testId }: { scopes: string[]; testId: string }) => (
  <List sx={{ '--ListItem-paddingX': '0px' }} data-testid={testId}>
    {toConsentScopes(scopes).map(({ id, label }) => (
      <ListItem key={id} data-testid="oauth-consent-scope">
        <Box>
          {/* textColor is explicit because Joy resolves body-sm to text.tertiary, which this
              theme defines at 50% alpha - 2.23:1 on the card in light mode, under WCAG AA.
              That left the plain-language line dimmer than the raw id below it, inverting
              the hierarchy: the explanation must stay the most readable text in the row. */}
          <Typography level="body-sm" textColor="text.primary" data-testid="oauth-consent-scope-label">
            {label ?? id}
          </Typography>
          {label && (
            <Typography level="body-xs" color="neutral" data-testid="oauth-consent-scope-id">
              {id}
            </Typography>
          )}
        </Box>
      </ListItem>
    ))}
  </List>
);

const OAuthAuthorizePage = () => {
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as Record<string, string | undefined>;
  const { accessToken, resetTokens } = useAccessToken();
  const logoUrl = useGetLogo();

  const [status, setStatus] = useState<'idle' | 'authorizing' | 'consent' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [consentInfo, setConsentInfo] = useState<ConsentInfo | null>(null);
  const [ceiling, setCeiling] = useState<ApiKeyExposureCeiling>('private');
  const [optedInSpending, setOptedInSpending] = useState<string[]>([]);
  const [spendCapDraft, setSpendCapDraft] = useState('');
  const didRun = useRef(false);

  const {
    client_id,
    redirect_uri,
    response_type,
    // Left to the server when absent: a relying party gets the identity scopes, a connector its MCP defaults.
    scope,
    state,
    code_challenge,
    code_challenge_method,
    nonce,
    prompt,
    screen_hint,
    // RFC 8707: an MCP connector names the MCP endpoint it wants a token for.
    resource,
  } = search;

  // Basic param validation
  // PKCE is optional - confidential clients (e.g. Cognito) use client_secret instead
  const paramsValid = client_id && redirect_uri && response_type === 'code';

  // Request an auth code. `consent` is true only after the user clicks Allow. A relying-party
  // client with no covering grant comes back with { consent_required } instead of a code.
  const requestCode = (consent?: boolean) => {
    setStatus('authorizing');
    fetch('/api/oauth/code', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        client_id,
        redirect_uri,
        scope,
        state,
        code_challenge,
        code_challenge_method,
        nonce,
        prompt,
        resource,
        ...(consent ? { consent: true } : {}),
        ...(consent && consentInfo?.ceilingOptions ? { exposure_ceiling: ceiling } : {}),
        ...(consent && optedInSpending.length > 0
          ? { spending_scopes: optedInSpending, monthly_spend_cap: parseMonthlySpendCap(spendCapDraft) }
          : {}),
      }),
    })
      .then(async r => {
        if (r.status === 401) {
          // Token expired - clear stale token so the re-render redirects to login
          resetTokens();
          return null;
        }
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          throw new Error(body.error_description || body.error || `Authorization failed (${r.status})`);
        }
        return r.json();
      })
      .then(result => {
        if (!result) return; // Redirecting to login after token reset

        const {
          code,
          consent_required,
          client_name,
          client_host,
          scopes,
          granted_scopes,
          exposure_ceiling,
          ceiling_options,
          client_verified,
          withheld_scopes,
          spending_scopes,
          monthly_spend_cap,
          iss,
          error,
          error_description,
        } = result;
        if (error) {
          setStatus('error');
          setErrorMsg(error_description || error);
          return;
        }
        if (consent_required) {
          setConsentInfo({
            clientName: client_name || client_id!,
            scopes: scopes || [],
            iss,
            clientHost: client_host,
            grantedScopes: granted_scopes,
            ceilingOptions: ceiling_options,
            clientVerified: client_verified,
            withheldScopes: withheld_scopes,
            spendingScopes: spending_scopes,
          });
          // Default off: nothing that spends credits is ticked until the user ticks it.
          setOptedInSpending([]);
          setSpendCapDraft(typeof monthly_spend_cap === 'number' ? String(monthly_spend_cap) : '');
          // Never preselect a ceiling the account may not pick, whatever the grant stored.
          setCeiling(ceiling_options?.includes(exposure_ceiling) ? exposure_ceiling : 'private');
          setStatus('consent');
          return;
        }

        const url = new URL(redirect_uri!);
        url.searchParams.set('code', code);
        if (state) url.searchParams.set('state', state);
        if (iss) url.searchParams.set('iss', iss);
        window.location.href = url.toString();
      })
      .catch(err => {
        setStatus('error');
        setErrorMsg(err.message);
      });
  };

  // OAuth 4.1.2.1: a denied consent returns the user to the client with error=access_denied.
  const denyConsent = () => {
    const url = new URL(redirect_uri!);
    url.searchParams.set('error', 'access_denied');
    if (state) url.searchParams.set('state', state);
    if (consentInfo?.iss) url.searchParams.set('iss', consentInfo.iss);
    window.location.href = url.toString();
  };

  useEffect(() => {
    if (!paramsValid) return;

    if (!accessToken) {
      const currentUrl = window.location.pathname + window.location.search;
      navigate({ to: screen_hint === 'signup' ? '/register' : '/login', search: { redirectTo: currentUrl } });
      return;
    }

    if (status !== 'idle' || didRun.current) return;
    didRun.current = true;
    requestCode();
  }, [accessToken, status, paramsValid, screen_hint]);

  if (!paramsValid) {
    return (
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          gap: 2,
        }}
      >
        <Typography level="h4" color="danger">
          Invalid authorization request
        </Typography>
        <Typography level="body-sm" color="neutral">
          Missing required parameters: client_id, redirect_uri, response_type=code, code_challenge,
          code_challenge_method=S256
        </Typography>
      </Box>
    );
  }

  if (status === 'error') {
    return (
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          gap: 2,
        }}
      >
        <Typography level="h4" color="danger">
          Authorization failed
        </Typography>
        {/* Same reason as the scope label below: the body-sm default lands on text.tertiary,
            which measures 2.27:1 here. An error the user cannot read is the worst one. */}
        <Typography level="body-sm" textColor="text.primary" data-testid="oauth-error-message">
          {errorMsg}
        </Typography>
        <Button variant="outlined" onClick={() => window.history.back()}>
          Go back
        </Button>
      </Box>
    );
  }

  if (status === 'consent' && consentInfo) {
    const {
      clientName,
      clientHost,
      scopes,
      grantedScopes = [],
      ceilingOptions,
      spendingScopes = [],
      clientVerified,
      withheldScopes = [],
    } = consentInfo;
    // Opt-in spending scopes get their own checkboxes below, so the plain lists leave them out.
    const listedScopes = scopes.filter(s => !spendingScopes.includes(s));
    const newScopes = listedScopes.filter(s => !grantedScopes.includes(s));
    const spendCap = parseMonthlySpendCap(spendCapDraft);
    const needsSpendCap = optedInSpending.length > 0;
    const spendCapInvalid = needsSpendCap && typeof spendCap !== 'number';
    // An empty field holds Allow but is not flagged as an error until something has been typed.
    const showSpendCapError = spendCapInvalid && spendCapDraft.trim() !== '';
    const grantsNothing = listedScopes.length === 0 && optedInSpending.length === 0;
    const toggleSpending = (id: string, checked: boolean) =>
      setOptedInSpending(current => (checked ? [...current, id] : current.filter(s => s !== id)));
    // The grant keeps every scope it already holds and the ceiling covers all of them, so show them all.
    const existingScopes = grantedScopes;
    const isStepUp = existingScopes.length > 0;
    return (
      <Box
        sx={theme => ({
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          px: 2,
          py: 4,
          backgroundColor: theme.palette.background.panel,
        })}
      >
        {/* Same logo treatment and 56px box as the login screen, so a user arriving here from a
            satellite app sees the brand they are about to authorize against, not a bare page. */}
        {/* Plain img, not next/image: this is a Tanstack SPA route and the optimizer endpoint
            buys nothing for a 56px logo. alt="" because the heading below already names the app. */}
        <Box component="img" src={logoUrl} alt="" sx={{ width: 56, height: 56, objectFit: 'contain', mb: 2 }} />

        <Sheet
          variant="outlined"
          sx={{
            width: '100%',
            maxWidth: 420,
            borderRadius: 'md',
            p: 3,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {clientHost ? (
            // A client names itself, so the host its metadata or redirect lives on is what the user can trust.
            <Box>
              <Typography level="h4" component="h1" data-testid="oauth-consent-client-host">
                {clientHost}
              </Typography>
              <Typography level="body-sm" textColor="text.primary" sx={{ mt: 0.5 }}>
                calls itself <strong data-testid="oauth-consent-client-name">{clientName}</strong> and is requesting
                access to your Bike4Mind account:
              </Typography>
            </Box>
          ) : (
            <Box>
              <Typography level="h4" component="h1" data-testid="oauth-consent-client-name">
                Authorize {clientName}
              </Typography>
              <Typography level="body-sm" color="neutral" sx={{ mt: 0.5 }}>
                {clientName} is requesting access to your Bike4Mind account:
              </Typography>
            </Box>
          )}

          {clientVerified === false && (
            <Alert color="warning" variant="soft" data-testid="oauth-consent-unverified">
              This app registered itself and is not verified. It cannot spend credits or publish beyond private.
            </Alert>
          )}

          {withheldScopes.length > 0 && (
            <Box>
              <Typography level="title-sm">Asked for, not granted</Typography>
              <ScopeList scopes={withheldScopes} testId="oauth-consent-withheld-scopes" />
            </Box>
          )}

          {isStepUp ? (
            <>
              {newScopes.length > 0 && (
                <Box>
                  <Typography level="title-sm">New permissions</Typography>
                  <ScopeList scopes={newScopes} testId="oauth-consent-new-scopes" />
                </Box>
              )}
              <Box>
                <Typography level="title-sm">Already allowed</Typography>
                <ScopeList scopes={existingScopes} testId="oauth-consent-existing-scopes" />
              </Box>
            </>
          ) : (
            listedScopes.length > 0 && <ScopeList scopes={listedScopes} testId="oauth-consent-scopes" />
          )}

          {spendingScopes.length > 0 && (
            <Box data-testid="oauth-consent-spending">
              <Typography level="title-sm">Spend credits (optional)</Typography>
              <Typography level="body-xs" textColor="text.primary" sx={{ mb: 1 }}>
                These use your credits. Tick only what you want {clientName} to do.
              </Typography>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {toConsentScopes(spendingScopes).map(({ id, label }) => (
                  <Checkbox
                    key={id}
                    checked={optedInSpending.includes(id)}
                    onChange={event => toggleSpending(id, event.target.checked)}
                    label={
                      // Typography inside a label renders inline, so each line is set to block.
                      <Box>
                        <Typography level="body-sm" textColor="text.primary" sx={{ display: 'block' }}>
                          {label ?? id}
                        </Typography>
                        {label && (
                          <Typography level="body-xs" color="neutral" sx={{ display: 'block' }}>
                            {id}
                          </Typography>
                        )}
                      </Box>
                    }
                    slotProps={{ input: { 'data-testid': `oauth-consent-spending-${id}` } }}
                  />
                ))}
              </Box>
              {needsSpendCap && (
                <FormControl error={showSpendCapError} sx={{ mt: 1.5 }}>
                  <FormLabel>Monthly spend cap (credits)</FormLabel>
                  <Input
                    type="number"
                    required
                    value={spendCapDraft}
                    onChange={event => setSpendCapDraft(event.target.value)}
                    slotProps={{ input: { min: 1, step: 1, 'data-testid': 'oauth-consent-spend-cap-input' } }}
                  />
                  <FormHelperText data-testid="oauth-consent-spend-cap-help">
                    {showSpendCapError
                      ? 'Enter a whole number of credits greater than 0.'
                      : 'Requests are refused once it has spent this much in a calendar month (UTC).'}
                  </FormHelperText>
                </FormControl>
              )}
            </Box>
          )}

          {ceilingOptions && (
            <FormControl>
              <FormLabel id="oauth-consent-ceiling-label">Widest audience it may publish or share to</FormLabel>
              <RadioGroup
                aria-labelledby="oauth-consent-ceiling-label"
                value={ceiling}
                onChange={event => setCeiling(event.target.value as ApiKeyExposureCeiling)}
                data-testid="oauth-consent-ceiling-select"
              >
                {EXPOSURE_CEILING_OPTIONS.map(option => (
                  <Radio
                    key={option.value}
                    value={option.value}
                    label={option.label}
                    disabled={!ceilingOptions.includes(option.value)}
                    slotProps={{ input: { 'data-testid': `oauth-consent-ceiling-${option.value}` } }}
                  />
                ))}
              </RadioGroup>
              {/* An unverified app is capped by its own alert above, not by the account's plan. */}
              {ceilingOptions.length === 1 && clientVerified !== false && (
                <Typography
                  level="body-xs"
                  textColor="text.primary"
                  sx={{ mt: 0.5 }}
                  data-testid="oauth-consent-ceiling-upgrade-note"
                >
                  Publishing to your organization or the public needs a paid plan.
                </Typography>
              )}
            </FormControl>
          )}

          {/* Directly under the list rather than floating at the viewport bottom, so the action
              reads as applying to the permissions above it. */}
          <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1 }}>
            <Button variant="plain" color="neutral" data-testid="oauth-consent-deny-btn" onClick={denyConsent}>
              Deny
            </Button>
            <Button
              variant="solid"
              data-testid="oauth-consent-allow-btn"
              disabled={spendCapInvalid || grantsNothing}
              onClick={() => requestCode(true)}
            >
              Allow
            </Button>
          </Box>
          <Typography level="body-xs" color="neutral" sx={{ mt: 1 }}>
            You can revoke this access at any time from{' '}
            <Link
              to="/profile"
              search={{ tab: 'security' }}
              style={{ textDecoration: 'underline', color: 'inherit' }}
              data-testid="oauth-consent-revoke-hint-link"
            >
              Security &rsaquo; Approved apps
            </Link>
            .
          </Typography>
        </Sheet>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        gap: 2,
      }}
    >
      <CircularProgress size="lg" />
      <Typography level="body-sm" color="neutral">
        {status === 'authorizing' ? 'Authorizing...' : 'Signing you in...'}
      </Typography>
    </Box>
  );
};

export default OAuthAuthorizePage;
