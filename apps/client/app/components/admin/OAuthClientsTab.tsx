import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  DialogContent,
  FormControl,
  FormHelperText,
  FormLabel,
  IconButton,
  Input,
  Link,
  MenuItem,
  Option,
  Select,
  Sheet,
  Stack,
  Switch,
  Textarea,
  Tooltip,
  Typography,
} from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import CopyIcon from '@mui/icons-material/ContentCopy';
import CheckIcon from '@mui/icons-material/Check';
import WarningRoundedIcon from '@mui/icons-material/WarningRounded';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  OAUTH_CLIENT_SCOPES,
  OAUTH_FEDERATED_DEFAULT_SCOPES,
  isOAuthClientScope,
  isOptInScope,
  type CreateOAuthClientInput,
  type OAuthClientUnpaidAccountLimits,
  type OAuthClientView,
  type OAuthClientWithSecret,
  type OAuthFederatedIdpInput,
  type UpdateOAuthClientInput,
} from '@bike4mind/common';
import {
  OAUTH_CLIENTS_QUERY_KEY as QUERY_KEY,
  OAUTH_CLIENT_STATS_QUERY_KEY,
  fetchOAuthClients,
  fetchOAuthClientStats,
  createOAuthClient,
  updateOAuthClient,
  rotateOAuthClientSecret,
} from '@client/app/utils/oauthClientAPICalls';
import { isAxiosError } from 'axios';
import { getErrorMessage } from '@client/app/utils/error';
import { useCopyToClipboard } from '@client/app/hooks/useCopyToClipboard';
import { useAdminSettings } from '@client/app/contexts/AdminSettingsContext';
import { AdminTab } from './adminSidebarConfig';
import { useCreditAnalysisStore } from './CreditAnalysis/store';
import { useAdminModal } from './useAdminModal';
import {
  ADMIN_REASON_PRESETS,
  ActionDialog,
  AdminDialog,
  AdminPageHeader,
  DataTable,
  EmptyState,
  type DataColumn,
} from './shared';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import { RowActionsMenu } from './shared/RowActionsMenu';
import { OAuthClientRolesSection } from './OAuthClientRolesSection';
import { AdminPermissionAction, useFullAdminOnlyReason, FULL_ADMIN_ONLY } from './shared/MissingPermission';
import { AdminTabAction } from './Models/AdminTabAction';
import { usersTabLinkSearch } from './Users/usersTabSearch';

type FederatedForm = {
  enabled: boolean;
  subjectSource: 'identities' | 'sub';
  issuer: string;
  audience: string;
  providerName: string;
  jwksUri: string;
};

type CreateForm = {
  name: string;
  redirectUris: string;
  postLogoutRedirectUris: string;
  firstParty: boolean;
  federated: FederatedForm;
  unpaidAccountsAllowed: boolean;
};

const emptyCreateForm: CreateForm = {
  name: '',
  redirectUris: '',
  postLogoutRedirectUris: '',
  firstParty: false,
  federated: { enabled: false, subjectSource: 'sub', issuer: '', audience: '', providerName: '', jwksUri: '' },
  unpaidAccountsAllowed: true,
};

const parseUris = (text: string) =>
  text
    .split('\n')
    .map(uri => uri.trim())
    .filter(Boolean);

const blankToUndefined = (value: string) => value.trim() || undefined;

const federatedInput = (f: FederatedForm): OAuthFederatedIdpInput => ({
  subjectSource: f.subjectSource,
  issuer: blankToUndefined(f.issuer),
  audience: blankToUndefined(f.audience),
  jwksUri: blankToUndefined(f.jwksUri),
  ...(f.subjectSource === 'identities' ? { providerName: blankToUndefined(f.providerName) } : {}),
});

export function buildCreatePayload(form: CreateForm): CreateOAuthClientInput {
  const postLogoutRedirectUris = parseUris(form.postLogoutRedirectUris);
  return {
    name: form.name,
    redirectUris: parseUris(form.redirectUris),
    ...(postLogoutRedirectUris.length ? { postLogoutRedirectUris } : {}),
    clientType: form.firstParty ? 'first-party' : 'relying-party',
    ...(form.federated.enabled ? { federatedIdp: federatedInput(form.federated) } : {}),
    ...(form.federated.enabled && !form.unpaidAccountsAllowed ? { unpaidAccountsAllowed: false } : {}),
  };
}

type EditForm = {
  redirectUris: string;
  postLogoutRedirectUris: string;
  scopes: string[];
  federated: FederatedForm;
  overwatchProductId: string;
  unpaidAccountsAllowed: boolean;
  unpaidLimits: UnpaidLimitsForm;
};

type UnpaidLimitsForm = { enabled: boolean; rpm: string; rpd: string; tpm: string; concurrent: string };
type UnpaidLimitFormKey = Exclude<keyof UnpaidLimitsForm, 'enabled'>;

type UnpaidLimitField = {
  formKey: UnpaidLimitFormKey;
  key: keyof OAuthClientUnpaidAccountLimits;
  label: string;
  unit: string;
  min: number;
  max: number;
  testid: string;
  settingKey: string;
  settingDefault: number;
};

// Bounds keep in sync with oauthClientUnpaidAccountLimitsSchema in oauthClient.ts.
const UNPAID_LIMIT_FIELDS: UnpaidLimitField[] = [
  {
    formKey: 'rpm',
    key: 'requestsPerMinute',
    label: 'Requests per minute',
    unit: '/min',
    min: 1,
    max: 10000,
    testid: 'rpm',
    settingKey: 'apiKeyUntrustedRateLimitPerMin',
    settingDefault: 20,
  },
  {
    formKey: 'rpd',
    key: 'requestsPerDay',
    label: 'Requests per day',
    unit: '/day',
    min: 0,
    max: 1000000,
    testid: 'rpd',
    settingKey: 'apiKeyUntrustedRequestsPerDay',
    settingDefault: 0,
  },
  {
    formKey: 'tpm',
    key: 'tokensPerMinute',
    label: 'Tokens per minute',
    unit: 'tokens/min',
    min: 0,
    max: 100000000,
    testid: 'tpm',
    settingKey: 'apiKeyUntrustedTokensPerMin',
    settingDefault: 0,
  },
  {
    formKey: 'concurrent',
    key: 'maxConcurrent',
    label: 'Concurrent completions',
    unit: 'at once',
    min: 0,
    max: 1000,
    testid: 'concurrent',
    settingKey: 'apiKeyUntrustedMaxConcurrent',
    settingDefault: 0,
  },
];

const DEFAULT_UNPAID_LIMITS: OAuthClientUnpaidAccountLimits = {
  requestsPerMinute: 20,
  requestsPerDay: 0,
  tokensPerMinute: 0,
  maxConcurrent: 0,
};

const formatCount = (n: number) => n.toLocaleString('en-US');

const parseLimitText = (text: string): number | null => {
  const digits = text.trim().replace(/,/g, '');
  return /^\d+$/.test(digits) ? Number(digits) : null;
};

export const validateUnpaidLimit = (field: UnpaidLimitField, text: string): string | null => {
  const n = parseLimitText(text);
  if (n === null) return 'Enter a whole number';
  if (n < field.min || n > field.max) return `Must be between ${formatCount(field.min)} and ${formatCount(field.max)}`;
  return null;
};

const unpaidLimitsFromForm = (form: UnpaidLimitsForm): OAuthClientUnpaidAccountLimits | null => {
  const limits: Partial<OAuthClientUnpaidAccountLimits> = {};
  for (const field of UNPAID_LIMIT_FIELDS) {
    const value = parseLimitText(form[field.formKey]);
    if (value === null || validateUnpaidLimit(field, form[field.formKey])) return null;
    limits[field.key] = value;
  }
  return limits as OAuthClientUnpaidAccountLimits;
};

const unpaidLimitsToForm = (limits: OAuthClientUnpaidAccountLimits, enabled: boolean): UnpaidLimitsForm => ({
  enabled,
  rpm: formatCount(limits.requestsPerMinute),
  rpd: formatCount(limits.requestsPerDay),
  tpm: formatCount(limits.tokensPerMinute),
  concurrent: formatCount(limits.maxConcurrent),
});

const describeUnpaidLimits = (l: OAuthClientUnpaidAccountLimits): string =>
  [
    l.requestsPerMinute ? `${formatCount(l.requestsPerMinute)}/min` : 'no per-minute limit',
    l.requestsPerDay ? `${formatCount(l.requestsPerDay)}/day` : 'no daily limit',
    l.tokensPerMinute ? `${formatCount(l.tokensPerMinute)} tokens/min` : 'no token limit',
    l.maxConcurrent ? `${formatCount(l.maxConcurrent)} at once` : 'no concurrency limit',
  ].join(', ');

// A stored trust config without subjectSource is the 'identities' shape (see resolveOAuthFederatedIdp).
export function federatedFormFromClient(client: OAuthClientView): FederatedForm {
  const idp = client.federatedIdp;
  return {
    enabled: !!idp,
    subjectSource: idp?.subjectSource ?? 'identities',
    issuer: idp?.issuer ?? '',
    audience: idp?.audience ?? '',
    providerName: idp?.providerName ?? '',
    jwksUri: idp?.jwksUri ?? '',
  };
}

export const editFormFromClient = (client: OAuthClientView): EditForm => ({
  redirectUris: client.redirectUris.join('\n'),
  postLogoutRedirectUris: (client.postLogoutRedirectUris ?? []).join('\n'),
  scopes: client.allowedScopes,
  federated: federatedFormFromClient(client),
  overwatchProductId: client.overwatchProductId ?? '',
  unpaidAccountsAllowed: client.unpaidAccountsAllowed !== false,
  unpaidLimits: unpaidLimitsToForm(client.unpaidAccountLimits ?? DEFAULT_UNPAID_LIMITS, !!client.unpaidAccountLimits),
});

/** Only the fields the admin changed, so an unrelated save never trips the server's concurrent-edit guards. */
export function buildEditPayload(
  client: OAuthClientView,
  form: EditForm,
  { canEditFederation = true }: { canEditFederation?: boolean } = {}
): UpdateOAuthClientInput {
  const payload: UpdateOAuthClientInput = {};

  const uris = parseUris(form.redirectUris);
  if (JSON.stringify(uris) !== JSON.stringify(client.redirectUris)) payload.redirectUris = uris;
  const logoutUris = parseUris(form.postLogoutRedirectUris);
  if (JSON.stringify(logoutUris) !== JSON.stringify(client.postLogoutRedirectUris ?? [])) {
    payload.postLogoutRedirectUris = logoutUris;
  }

  const stored = new Set(client.allowedScopes);
  const wanted = new Set(form.scopes);
  if (stored.size !== wanted.size || [...wanted].some(scope => !stored.has(scope))) {
    payload.allowedScopes = [
      ...client.allowedScopes.filter(scope => wanted.has(scope)),
      ...OAUTH_CLIENT_SCOPES.filter(scope => wanted.has(scope) && !stored.has(scope)),
    ];
  }

  const before = federatedFormFromClient(client);
  const after = form.federated;
  // The server takes federatedIdp from full admins only, so a delegate's save never carries it.
  const federationChanged =
    after.enabled !== before.enabled || (after.enabled && JSON.stringify(after) !== JSON.stringify(before));
  if (canEditFederation && federationChanged) {
    payload.federatedIdp = after.enabled ? federatedInput(after) : null;
  }

  const product = form.overwatchProductId.trim();
  if (product !== (client.overwatchProductId ?? '')) payload.overwatchProductId = product || null;
  if (form.unpaidAccountsAllowed !== (client.unpaidAccountsAllowed !== false)) {
    payload.unpaidAccountsAllowed = form.unpaidAccountsAllowed;
  }

  const storedLimits = client.unpaidAccountLimits;
  // The server refuses unpaid limits on a non-federated client, so dropping federation drops them too.
  if (form.federated.enabled && form.unpaidLimits.enabled) {
    const wanted = unpaidLimitsFromForm(form.unpaidLimits);
    if (wanted && (!storedLimits || UNPAID_LIMIT_FIELDS.some(f => wanted[f.key] !== storedLimits[f.key]))) {
      payload.unpaidAccountLimits = wanted;
    }
  } else if (storedLimits) {
    payload.unpaidAccountLimits = null;
  }
  return payload;
}

export const removedScopes = (client: OAuthClientView, payload: UpdateOAuthClientInput): string[] =>
  payload.allowedScopes ? client.allowedScopes.filter(scope => !payload.allowedScopes?.includes(scope)) : [];

function FederatedTrustFields({
  value,
  onChange,
  testIdPrefix,
  audiencePlaceholder,
  disabled = false,
}: {
  value: FederatedForm;
  onChange: (patch: Partial<FederatedForm>) => void;
  testIdPrefix: string;
  audiencePlaceholder: string;
  disabled?: boolean;
}) {
  return (
    <Sheet variant="soft" sx={{ p: 1.5, borderRadius: 'sm' }}>
      <Stack spacing={1.25}>
        <FormControl>
          <FormLabel>Subject source</FormLabel>
          <Select
            value={value.subjectSource}
            disabled={disabled}
            onChange={(_e, v) => v && onChange({ subjectSource: v })}
            data-testid={`${testIdPrefix}-subject-select`}
          >
            <Option value="sub">sub - app signs in against B4M directly</Option>
            <Option value="identities">identities - app&apos;s Cognito pool federates B4M</Option>
          </Select>
        </FormControl>
        <FormControl required>
          <FormLabel>Issuer</FormLabel>
          <Input
            value={value.issuer}
            onChange={e => onChange({ issuer: e.target.value })}
            disabled={disabled}
            slotProps={{ input: { 'data-testid': `${testIdPrefix}-issuer-input` } }}
          />
        </FormControl>
        <FormControl required={value.subjectSource === 'identities'}>
          <FormLabel>Audience</FormLabel>
          <Input
            placeholder={value.subjectSource === 'sub' ? audiencePlaceholder : ''}
            value={value.audience}
            onChange={e => onChange({ audience: e.target.value })}
            disabled={disabled}
            slotProps={{ input: { 'data-testid': `${testIdPrefix}-audience-input` } }}
          />
        </FormControl>
        {value.subjectSource === 'identities' && (
          <FormControl required>
            <FormLabel>Provider name</FormLabel>
            <Input
              value={value.providerName}
              onChange={e => onChange({ providerName: e.target.value })}
              disabled={disabled}
              slotProps={{ input: { 'data-testid': `${testIdPrefix}-provider-input` } }}
            />
          </FormControl>
        )}
        <FormControl required={value.subjectSource === 'sub'}>
          <FormLabel>JWKS URI</FormLabel>
          <Input
            placeholder={
              value.subjectSource === 'sub' ? '<issuer>/api/oauth/jwks' : 'Defaults to <issuer>/.well-known/jwks.json'
            }
            value={value.jwksUri}
            onChange={e => onChange({ jwksUri: e.target.value })}
            disabled={disabled}
            slotProps={{ input: { 'data-testid': `${testIdPrefix}-jwks-input` } }}
          />
        </FormControl>
      </Stack>
    </Sheet>
  );
}

const UNPAID_ACCOUNTS_LABEL = 'Starter and free accounts may use this app';

function UnpaidAccountsToggle({
  checked,
  onChange,
  testid,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  testid: string;
}) {
  return (
    <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
      <Box>
        <FormLabel>{UNPAID_ACCOUNTS_LABEL}</FormLabel>
        <FormHelperText sx={{ mt: 0 }} data-testid={`${testid}-helper`}>
          Keys from this app&apos;s AI-token exchange work for accounts without a paid plan. Off requires a paid plan or
          purchased credits for this app&apos;s keys under the open and paid API key settings.
        </FormHelperText>
      </Box>
      <Switch
        checked={checked}
        onChange={e => onChange(e.target.checked)}
        slotProps={{ input: { 'data-testid': testid } }}
      />
    </FormControl>
  );
}

function UnpaidAccountLimitsFields({
  value,
  onChange,
  stored,
  unpaidAllowed,
}: {
  value: UnpaidLimitsForm;
  onChange: (patch: Partial<UnpaidLimitsForm>) => void;
  stored: OAuthClientUnpaidAccountLimits | undefined;
  unpaidAllowed: boolean;
}) {
  const { authedSettingsLoaded, getSettingNumber, getSettingBoolean } = useAdminSettings();
  const globals: OAuthClientUnpaidAccountLimits | null = authedSettingsLoaded
    ? {
        requestsPerMinute: getSettingNumber('apiKeyUntrustedRateLimitPerMin', 20),
        requestsPerDay: getSettingNumber('apiKeyUntrustedRequestsPerDay', 0),
        tokensPerMinute: getSettingNumber('apiKeyUntrustedTokensPerMin', 0),
        maxConcurrent: getSettingNumber('apiKeyUntrustedMaxConcurrent', 0),
      }
    : null;
  const trustGateOff = authedSettingsLoaded && !getSettingBoolean('apiKeyTrustGateEnabled', true);

  const toggle = (enabled: boolean) =>
    onChange(enabled ? unpaidLimitsToForm(stored ?? globals ?? DEFAULT_UNPAID_LIMITS, true) : { enabled: false });

  return (
    <Stack spacing={1.25} data-testid="oauth-client-edit-unpaid-limits-section">
      <Box>
        <Typography level="title-md">Unpaid account limits</Typography>
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
          Limits for keys this app mints for accounts without a plan or approval. Paid and approved accounts are not
          affected.
        </Typography>
      </Box>

      {trustGateOff && (
        <Typography
          level="body-sm"
          sx={{ color: 'admin.inkMuted' }}
          data-testid="oauth-client-edit-unpaid-limits-trust-gate-text"
        >
          The API key trust gate is off, so no account is limited as unpaid.
        </Typography>
      )}

      {!unpaidAllowed && (
        <Typography
          level="body-sm"
          sx={{ color: 'admin.inkMuted' }}
          data-testid="oauth-client-edit-unpaid-limits-disabled-hint"
        >
          {`Unpaid accounts cannot use this app. Turn on "${UNPAID_ACCOUNTS_LABEL}" for these limits to apply.`}
        </Typography>
      )}

      <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <FormLabel>Use custom limits for unpaid accounts</FormLabel>
        <Switch
          checked={value.enabled}
          disabled={!unpaidAllowed}
          onChange={e => toggle(e.target.checked)}
          slotProps={{ input: { 'data-testid': 'oauth-client-edit-unpaid-limits-switch' } }}
        />
      </FormControl>

      {!value.enabled && globals && (
        <Typography
          level="body-sm"
          sx={{ color: 'admin.inkMuted' }}
          data-testid="oauth-client-edit-unpaid-limits-global-text"
        >
          {`Using global limits: ${describeUnpaidLimits(globals)}.`}
        </Typography>
      )}

      {value.enabled && (
        <>
          <Stack direction="row" gap={1.5} flexWrap="wrap" useFlexGap>
            {UNPAID_LIMIT_FIELDS.map(field => {
              const text = value[field.formKey];
              const error = validateUnpaidLimit(field, text);
              const globalValue = globals?.[field.key];
              return (
                <FormControl
                  key={field.formKey}
                  error={!!error}
                  disabled={!unpaidAllowed}
                  sx={{ flex: '1 1 12rem', minWidth: 0 }}
                >
                  <FormLabel>{field.label}</FormLabel>
                  <Input
                    value={text}
                    placeholder={globalValue === undefined ? undefined : formatCount(globalValue)}
                    onChange={e => onChange({ [field.formKey]: e.target.value })}
                    onBlur={() => {
                      const n = parseLimitText(text);
                      if (n !== null) onChange({ [field.formKey]: formatCount(n) });
                    }}
                    slotProps={{
                      input: {
                        inputMode: 'numeric',
                        'data-testid': `oauth-client-edit-unpaid-limits-${field.testid}-input`,
                        style: { textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
                      },
                    }}
                    endDecorator={
                      <Typography level="body-xs" sx={{ color: 'text.secondary' }}>
                        {field.unit}
                      </Typography>
                    }
                  />
                  {error ? (
                    <FormHelperText>{error}</FormHelperText>
                  ) : (
                    globalValue !== undefined && (
                      <FormHelperText>
                        {globalValue === 0 ? 'Global: no limit' : `Global: ${formatCount(globalValue)}`}
                      </FormHelperText>
                    )
                  )}
                  {field.formKey === 'tpm' && (
                    <FormHelperText>
                      Counts every token in a request, cache reads included. Size it from full counted tokens, not
                      billed input.
                    </FormHelperText>
                  )}
                </FormControl>
              );
            })}
          </Stack>
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            0 means no limit of that kind. Each key&apos;s own rate limit still applies. Changes take up to a minute to
            apply.
          </Typography>
        </>
      )}
    </Stack>
  );
}

function CopyField({ label, value, testid }: { label: string; value: string; testid: string }) {
  const { copied, handleCopyToClipboard } = useCopyToClipboard();
  return (
    <FormControl>
      <FormLabel>{label}</FormLabel>
      <Stack direction="row" spacing={1} alignItems="center">
        <Input
          value={value}
          readOnly
          sx={{ flex: 1, fontFamily: 'monospace', fontSize: '13px' }}
          slotProps={{ input: { 'data-testid': `${testid}-value` } }}
        />
        <Tooltip title={copied ? 'Copied!' : `Copy ${label.toLowerCase()}`}>
          <IconButton
            variant="outlined"
            onClick={() => handleCopyToClipboard(value)}
            data-testid={`${testid}-copy-btn`}
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </IconButton>
        </Tooltip>
      </Stack>
    </FormControl>
  );
}

function SecretModal({
  result,
  rotated,
  onClose,
}: {
  result: OAuthClientWithSecret;
  rotated: boolean;
  onClose: () => void;
}) {
  return (
    <AdminDialog
      title={rotated ? 'Client secret rotated' : 'OAuth client registered'}
      width={640}
      // AdminDialog hands Joy's close reason through. The secret is shown once, so Esc and a backdrop
      // click must not dismiss it. The close button (reason closeClick) and Done close it; Esc and
      // backdrop are pinned in OAuthClientsTab.test.tsx.
      onClose={reason => {
        if (reason === 'backdropClick' || reason === 'escapeKeyDown') return;
        onClose();
      }}
      data-testid="oauth-client-secret-modal"
    >
      <Typography level="body-sm" sx={{ color: 'text.tertiary' }}>
        {result.client.name}
      </Typography>
      <Alert color="warning" startDecorator={<WarningRoundedIcon />} sx={{ my: 1.5 }}>
        <Typography level="body-sm" data-testid="oauth-client-secret-notice">
          The client secret will not be shown again. Copy it now and store it in the app&apos;s secret manager.
          {rotated && ' The previous secret has stopped working.'}
        </Typography>
      </Alert>
      <Stack spacing={1.5}>
        <CopyField label="Client ID" value={result.client.clientId} testid="oauth-client-secret-modal-client-id" />
        <CopyField label="Client secret" value={result.clientSecret} testid="oauth-client-secret-modal-secret" />
      </Stack>
      <Stack direction="row" justifyContent="flex-end" mt={2}>
        <Button onClick={onClose} data-testid="oauth-client-secret-done-btn">
          Done
        </Button>
      </Stack>
    </AdminDialog>
  );
}

const UsageDash = () => (
  <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
    {'\u2014'}
  </Typography>
);

/** DataTable hides `[data-row-actions]` until the row is hovered or focused, so the copy button appears on hover. */
function ClientIdCell({ clientId }: { clientId: string }) {
  const { copied, handleCopyToClipboard } = useCopyToClipboard();
  return (
    <Stack direction="row" alignItems="center" gap={0.5} sx={{ minWidth: 0 }}>
      <Typography level="body-xs" noWrap title={clientId} sx={{ fontFamily: 'monospace', minWidth: 0 }}>
        {clientId}
      </Typography>
      <Box data-row-actions sx={{ display: 'inline-flex', flexShrink: 0 }}>
        <Tooltip title={copied ? 'Copied' : 'Copy client ID'}>
          <IconButton
            size="sm"
            variant="plain"
            aria-label="Copy client ID"
            onClick={() => handleCopyToClipboard(clientId)}
            data-testid={`oauth-client-copy-id-${clientId}`}
            sx={{ '--IconButton-size': '22px', minHeight: 22, minWidth: 22, color: 'admin.inkMuted' }}
          >
            {copied ? <CheckIcon sx={{ fontSize: 14 }} /> : <CopyIcon sx={{ fontSize: 13 }} />}
          </IconButton>
        </Tooltip>
      </Box>
    </Stack>
  );
}

const isConfidential = (client: OAuthClientView) => client.tokenEndpointAuthMethod === 'client_secret_post';

// Mirrors the PATCH and rotate-secret routes: a first-party client is a trust anchor, so only full admins change it.
const firstPartyBlockedReason = (client: OAuthClientView, writeBlocked: string | null) =>
  writeBlocked && client.clientType === 'first-party'
    ? 'Only full administrators can change a first-party client'
    : null;

function ClientRowMenu({
  client,
  blockedReason,
  onEdit,
  onRotate,
  onViewUsage,
  onManageRoles,
}: {
  client: OAuthClientView;
  blockedReason: string | null;
  onEdit: () => void;
  onRotate: () => void;
  onViewUsage: () => void;
  onManageRoles: () => void;
}) {
  return (
    <RowActionsMenu testId={`oauth-client-actions-${client.clientId}`} ariaLabel={`Actions for ${client.name}`}>
      <AdminPermissionAction requirement="identity:manage" blockedReason={blockedReason}>
        {disabled => (
          <MenuItem disabled={disabled} onClick={onEdit} data-testid={`oauth-client-edit-${client.clientId}`}>
            Edit client
          </MenuItem>
        )}
      </AdminPermissionAction>
      <MenuItem onClick={onManageRoles} data-testid={`oauth-client-roles-${client.clientId}`}>
        Manage roles
      </MenuItem>
      <AdminTabAction tab={AdminTab.CreditAnalytics}>
        {disabled => (
          <MenuItem disabled={disabled} onClick={onViewUsage} data-testid={`oauth-client-usage-${client.clientId}`}>
            View usage
          </MenuItem>
        )}
      </AdminTabAction>
      {isConfidential(client) && (
        <AdminPermissionAction requirement="identity:manage" blockedReason={blockedReason}>
          {disabled => (
            <MenuItem disabled={disabled} onClick={onRotate} data-testid={`oauth-client-rotate-${client.clientId}`}>
              Rotate secret
            </MenuItem>
          )}
        </AdminPermissionAction>
      )}
    </RowActionsMenu>
  );
}

export default function OAuthClientsTab() {
  const writeBlocked = useFullAdminOnlyReason();
  const canEditFederation = writeBlocked === null;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<CreateForm>(emptyCreateForm);
  const [formError, setFormError] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<OAuthClientView | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [narrowing, setNarrowing] = useState<{
    removed: string[];
    dropsTrust: boolean;
    payload: UpdateOAuthClientInput;
  } | null>(null);
  const [rotateTarget, setRotateTarget] = useState<OAuthClientView | null>(null);
  const [deactivateTarget, setDeactivateTarget] = useState<OAuthClientView | null>(null);
  const [rolesTarget, setRolesTarget] = useState<OAuthClientView | null>(null);
  // The secret is held in state and in the create/rotate mutation result; both are cleared when the modal closes (gcTime 0).
  const [secretResult, setSecretResult] = useState<{ result: OAuthClientWithSecret; rotated: boolean } | null>(null);

  const {
    data: clients = [],
    isPending,
    isError,
    error: listError,
    refetch,
  } = useQuery({ queryKey: [QUERY_KEY], queryFn: fetchOAuthClients });
  // Separate from the list so a stats failure never breaks the tab; it shows dashes instead.
  const { data: usage, isError: usageFailed } = useQuery({
    queryKey: [OAUTH_CLIENT_STATS_QUERY_KEY],
    queryFn: fetchOAuthClientStats,
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: [QUERY_KEY] });

  const createMutation = useMutation({
    mutationFn: () => createOAuthClient(buildCreatePayload(createForm)),
    gcTime: 0,
    onSuccess: result => {
      invalidate();
      setCreateOpen(false);
      setSecretResult({ result, rotated: false });
    },
    onError: (error: unknown) => setFormError(getErrorMessage(error)),
  });

  const editMutation = useMutation({
    mutationFn: ({ client, payload }: { client: OAuthClientView; payload: UpdateOAuthClientInput }) =>
      updateOAuthClient(client.id, { ...payload, expectedUpdatedAt: client.updatedAt }),
    onSuccess: client => {
      invalidate();
      setNarrowing(null);
      setEditTarget(null);
      toast.success(`Updated ${client.name}`);
    },
    onError: (error: unknown) => {
      invalidate();
      setNarrowing(null);
      const message = getErrorMessage(error);
      setFormError(
        isAxiosError(error) && error.response?.status === 409
          ? `${message} Close and reopen this client to load the latest changes.`
          : message
      );
    },
  });

  const activeMutation = useMutation({
    mutationFn: ({ client, isActive }: { client: OAuthClientView; isActive: boolean }) =>
      updateOAuthClient(client.id, { isActive }),
    onSuccess: client => {
      invalidate();
      setDeactivateTarget(null);
      toast.success(`${client.name} ${client.isActive ? 'activated' : 'deactivated'}`);
    },
    onError: (error: unknown) => toast.error(getErrorMessage(error)),
  });

  const rotateMutation = useMutation({
    mutationFn: (client: OAuthClientView) => rotateOAuthClientSecret(client.id),
    gcTime: 0,
    onSuccess: result => {
      invalidate();
      setRotateTarget(null);
      setSecretResult({ result, rotated: true });
    },
    onError: (error: unknown) => toast.error(getErrorMessage(error)),
  });

  const openCreate = () => {
    setCreateForm(emptyCreateForm);
    setFormError(null);
    setCreateOpen(true);
  };

  const openEdit = (client: OAuthClientView) => {
    setEditForm(editFormFromClient(client));
    setFormError(null);
    setEditTarget(client);
  };

  const setFederated = (patch: Partial<FederatedForm>) =>
    setCreateForm(f => ({ ...f, federated: { ...f.federated, ...patch } }));

  const setEditFederated = (patch: Partial<FederatedForm>) =>
    setEditForm(f => f && { ...f, federated: { ...f.federated, ...patch } });

  const toggleEditFederated = (enabled: boolean) =>
    setEditForm(
      f =>
        f && {
          ...f,
          federated: { ...f.federated, enabled },
          scopes: enabled ? [...new Set([...f.scopes, ...OAUTH_FEDERATED_DEFAULT_SCOPES])] : f.scopes,
        }
    );

  const toggleEditScope = (scope: string, checked: boolean) =>
    setEditForm(f => f && { ...f, scopes: checked ? [...f.scopes, scope] : f.scopes.filter(s => s !== scope) });

  const setEditUnpaidLimits = (patch: Partial<UnpaidLimitsForm>) =>
    setEditForm(f => f && { ...f, unpaidLimits: { ...f.unpaidLimits, ...patch } });

  const unpaidLimitsInvalid =
    !!editForm?.federated.enabled &&
    editForm.unpaidLimits.enabled &&
    UNPAID_LIMIT_FIELDS.some(f => validateUnpaidLimit(f, editForm.unpaidLimits[f.formKey]));

  const saveEdit = (editTarget: OAuthClientView, editForm: EditForm) => {
    setFormError(null);
    const payload = buildEditPayload(editTarget, editForm, { canEditFederation });
    if (Object.keys(payload).length === 0) return setEditTarget(null);
    const removed = removedScopes(editTarget, payload);
    const dropsTrust = payload.federatedIdp === null && !!editTarget.federatedIdp;
    if (removed.length || dropsTrust) return setNarrowing({ removed, dropsTrust, payload });
    editMutation.mutate({ client: editTarget, payload });
  };

  const columns: DataColumn<OAuthClientView>[] = [
    {
      id: 'name',
      label: 'Name',
      width: '10rem',
      render: client => (
        <Stack gap={0.5} alignItems="flex-start" sx={{ minWidth: 0 }}>
          <Typography
            level="body-sm"
            fontWeight="lg"
            textColor="text.primary"
            noWrap
            title={client.name}
            sx={{ maxWidth: '100%' }}
            data-testid={`oauth-client-name-${client.clientId}`}
          >
            {client.name}
          </Typography>
          {client.federatedIdp && (
            <Chip size="sm" variant="soft" color="neutral">
              federated
            </Chip>
          )}
          {client.unpaidAccountLimits && (
            <Chip
              size="sm"
              variant="soft"
              color="neutral"
              title={describeUnpaidLimits(client.unpaidAccountLimits)}
              data-testid={`oauth-client-unpaid-limits-chip-${client.clientId}`}
            >
              custom unpaid limits
            </Chip>
          )}
        </Stack>
      ),
    },
    {
      id: 'clientId',
      label: 'Client ID',
      width: '14rem',
      render: client => <ClientIdCell clientId={client.clientId} />,
    },
    {
      id: 'signups',
      label: 'Sign-ups (7d / 30d)',
      width: '8.5rem',
      render: client => {
        const counts = usage?.[client.clientId];
        if (usageFailed || !counts) return <UsageDash />;
        return (
          <AdminTabAction tab={AdminTab.Users} testId={`oauth-client-signups-blocked-${client.clientId}`}>
            {disabled => (
              <Link
                component="button"
                type="button"
                level="body-sm"
                disabled={disabled}
                aria-disabled={disabled}
                onClick={() => {
                  // Joy's Link only styles itself disabled, so keyboard activation still fires the click.
                  if (disabled) return;
                  void navigate({
                    to: '/admin',
                    search: usersTabLinkSearch({ signupClient: client.clientId, signedUp: 'month' }),
                  });
                }}
                data-testid={`oauth-client-signups-link-${client.clientId}`}
              >
                {`${counts.signups7d} / ${counts.signups30d}`}
              </Link>
            )}
          </AdminTabAction>
        );
      },
    },
    {
      id: 'activeUsers',
      label: 'Active users (7d / 30d)',
      width: '8.5rem',
      render: client => {
        const counts = usage?.[client.clientId];
        if (usageFailed || !counts) return <UsageDash />;
        return (
          <Typography level="body-sm" data-testid={`oauth-client-active-users-${client.clientId}`}>
            {`${counts.activeUsers7d} / ${counts.activeUsers30d}`}
          </Typography>
        );
      },
    },
    {
      id: 'type',
      label: 'Type',
      width: '8rem',
      render: client => (
        <Stack gap={0.25} alignItems="flex-start">
          <Chip size="sm" variant="soft" color="neutral">
            {client.clientType}
          </Chip>
          {!isConfidential(client) && (
            <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
              public (PKCE)
            </Typography>
          )}
        </Stack>
      ),
    },
    {
      id: 'redirectUris',
      label: 'Redirect URIs',
      render: client => (
        <Stack spacing={0.25} sx={{ minWidth: 0 }}>
          {client.redirectUris.map(uri => (
            <Typography key={uri} level="body-xs" noWrap title={uri} sx={{ fontFamily: 'monospace', maxWidth: '100%' }}>
              {uri}
            </Typography>
          ))}
        </Stack>
      ),
    },
    {
      id: 'scopes',
      label: 'Scopes',
      width: '12rem',
      render: client => (
        <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
          {client.allowedScopes.map(scope => (
            <Chip key={scope} size="sm" variant="outlined">
              {scope}
            </Chip>
          ))}
        </Stack>
      ),
    },
    {
      id: 'active',
      label: 'Active',
      width: '5rem',
      render: client => (
        <AdminPermissionAction
          requirement="identity:manage"
          blockedReason={firstPartyBlockedReason(client, writeBlocked)}
        >
          {disabled => (
            <Switch
              size="sm"
              checked={client.isActive}
              disabled={disabled || (activeMutation.isPending && activeMutation.variables?.client.id === client.id)}
              onChange={() =>
                client.isActive ? setDeactivateTarget(client) : activeMutation.mutate({ client, isActive: true })
              }
              slotProps={{ input: { 'data-testid': `oauth-client-toggle-${client.clientId}` } }}
            />
          )}
        </AdminPermissionAction>
      ),
    },
    {
      id: 'createdAt',
      label: 'Created',
      width: '7rem',
      render: client => (
        <Typography level="body-xs" noWrap sx={client.createdAt ? undefined : { color: 'admin.inkMuted' }}>
          {client.createdAt ? new Date(client.createdAt).toLocaleDateString() : '-'}
        </Typography>
      ),
    },
  ];

  return (
    <Stack sx={{ gap: ADMIN_REGION_GAP, minWidth: 0 }} data-testid="oauth-clients-tab">
      <AdminPageHeader
        title="OAuth clients"
        count={isPending || (isError && clients.length === 0) ? undefined : clients.length}
        description={
          'Apps registered to use "Sign in with Bike4Mind". Each client authenticates at the token endpoint with its secret, and may only redirect to its registered URIs (exact match). Active users counts people who signed in through the app since sign-in tracking began, so it includes existing accounts.'
        }
        actions={
          <AdminPermissionAction requirement={FULL_ADMIN_ONLY} blockedReason={writeBlocked}>
            {disabled => (
              <Button
                size="sm"
                startDecorator={<AddIcon />}
                disabled={disabled}
                onClick={openCreate}
                data-testid="oauth-client-add-btn"
              >
                Register client
              </Button>
            )}
          </AdminPermissionAction>
        }
      />

      {isError && clients.length > 0 && (
        <Alert color="warning" variant="soft" data-testid="oauth-clients-refresh-error">
          {`Could not refresh OAuth clients, showing the last loaded list: ${getErrorMessage(listError)}`}
        </Alert>
      )}

      <DataTable
        label="OAuth clients"
        testId="oauth-clients-table"
        rows={clients}
        columns={columns}
        getRowId={client => client.id}
        rowTestId={client => `oauth-client-row-${client.clientId}`}
        loading={isPending}
        error={
          isError && clients.length === 0 ? `Could not load OAuth clients: ${getErrorMessage(listError)}` : undefined
        }
        onRetry={() => void refetch()}
        empty={
          <Box data-testid="oauth-clients-empty">
            <EmptyState
              title="No OAuth clients registered yet"
              description="Register an app to let it offer Sign in with Bike4Mind."
              action={
                <AdminPermissionAction requirement={FULL_ADMIN_ONLY} blockedReason={writeBlocked}>
                  {disabled => (
                    <Button
                      size="sm"
                      variant="outlined"
                      startDecorator={<AddIcon />}
                      disabled={disabled}
                      onClick={openCreate}
                      data-testid="oauth-clients-empty-add-btn"
                    >
                      Register client
                    </Button>
                  )}
                </AdminPermissionAction>
              }
            />
          </Box>
        }
        rowActions={client => (
          <ClientRowMenu
            client={client}
            blockedReason={firstPartyBlockedReason(client, writeBlocked)}
            onEdit={() => openEdit(client)}
            onRotate={() => setRotateTarget(client)}
            onManageRoles={() => setRolesTarget(client)}
            onViewUsage={() => {
              useCreditAnalysisStore.getState().openSideApps(client.clientId);
              useAdminModal.getState().setActiveTab(AdminTab.CreditAnalytics);
            }}
          />
        )}
        // Fixed columns total 76.5rem; redirect URIs take the rest and truncate. Below 85rem the table
        // scrolls sideways inside its frame.
        minWidth="85rem"
        maxHeight="none"
        pagination={false}
      />

      {rolesTarget && (
        <OAuthClientRolesSection key={rolesTarget.id} client={rolesTarget} onClose={() => setRolesTarget(null)} />
      )}

      <AdminDialog
        open={createOpen}
        onClose={() => !createMutation.isPending && setCreateOpen(false)}
        closeDisabled={createMutation.isPending}
        title="Register OAuth client"
        width={560}
        data-testid="oauth-client-create-modal"
      >
        <DialogContent>
          <Stack spacing={1.5}>
            <FormControl required>
              <FormLabel>Name</FormLabel>
              <Input
                autoFocus
                placeholder="My App"
                value={createForm.name}
                onChange={e => setCreateForm(f => ({ ...f, name: e.target.value }))}
                slotProps={{ input: { 'data-testid': 'oauth-client-name-input' } }}
              />
              <FormHelperText>Shown to users on the consent screen. Must be unique.</FormHelperText>
            </FormControl>

            <FormControl required>
              <FormLabel>Redirect URIs</FormLabel>
              <Textarea
                minRows={2}
                placeholder={'https://app.example.com/callback\nhttps://app.example.com/other'}
                value={createForm.redirectUris}
                onChange={e => setCreateForm(f => ({ ...f, redirectUris: e.target.value }))}
                slotProps={{ textarea: { 'data-testid': 'oauth-client-redirect-uris-input' } }}
              />
              <FormHelperText>
                One absolute URL per line, matched exactly. Must be https; http is allowed only for localhost.
              </FormHelperText>
            </FormControl>

            <FormControl>
              <FormLabel>Post-logout redirect URIs</FormLabel>
              <Textarea
                minRows={1}
                placeholder="https://app.example.com/signed-out"
                value={createForm.postLogoutRedirectUris}
                onChange={e => setCreateForm(f => ({ ...f, postLogoutRedirectUris: e.target.value }))}
                slotProps={{ textarea: { 'data-testid': 'oauth-client-post-logout-uris-input' } }}
              />
              <FormHelperText>
                Optional. Where the app may return users after signing them out of Bike4Mind.
              </FormHelperText>
            </FormControl>

            <Checkbox
              label="First-party client (B4M-owned; receives a full session instead of a scoped token)"
              checked={createForm.firstParty}
              onChange={e => setCreateForm(f => ({ ...f, firstParty: e.target.checked }))}
              slotProps={{ input: { 'data-testid': 'oauth-client-first-party-checkbox' } }}
            />

            <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <Box>
                <FormLabel>Federated trust</FormLabel>
                <FormHelperText sx={{ mt: 0 }}>
                  Lets the app mint per-user AI keys via /api/oauth/ai-token.
                </FormHelperText>
              </Box>
              <Switch
                checked={createForm.federated.enabled}
                onChange={e => setFederated({ enabled: e.target.checked })}
                slotProps={{ input: { 'data-testid': 'oauth-client-federated-switch' } }}
              />
            </FormControl>

            {createForm.federated.enabled && (
              <FederatedTrustFields
                value={createForm.federated}
                onChange={setFederated}
                testIdPrefix="oauth-client-federated"
                audiencePlaceholder="Defaults to the new client_id"
              />
            )}

            {createForm.federated.enabled && (
              <UnpaidAccountsToggle
                checked={createForm.unpaidAccountsAllowed}
                onChange={unpaidAccountsAllowed => setCreateForm(f => ({ ...f, unpaidAccountsAllowed }))}
                testid="oauth-client-unpaid-accounts-switch"
              />
            )}

            {formError && (
              <Alert color="danger" variant="soft" data-testid="oauth-client-form-error">
                {formError}
              </Alert>
            )}

            <Stack direction="row" justifyContent="flex-end" spacing={1}>
              <Button
                variant="plain"
                color="neutral"
                disabled={createMutation.isPending}
                onClick={() => setCreateOpen(false)}
              >
                Cancel
              </Button>
              <Button
                onClick={() => {
                  setFormError(null);
                  createMutation.mutate();
                }}
                loading={createMutation.isPending}
                data-testid="oauth-client-create-submit-btn"
              >
                Register client
              </Button>
            </Stack>
          </Stack>
        </DialogContent>
      </AdminDialog>

      <AdminDialog
        open={!!editTarget}
        onClose={() => !editMutation.isPending && setEditTarget(null)}
        closeDisabled={editMutation.isPending}
        title="Edit OAuth client"
        width={560}
        data-testid="oauth-client-edit-modal"
      >
        <DialogContent>
          <Typography level="body-sm" sx={{ color: 'text.tertiary' }}>
            {editTarget?.name}
          </Typography>
          {editTarget && editForm && (
            <Stack spacing={2}>
              <FormControl required>
                <FormLabel>Redirect URIs</FormLabel>
                <Textarea
                  minRows={3}
                  value={editForm.redirectUris}
                  onChange={e => setEditForm(f => f && { ...f, redirectUris: e.target.value })}
                  slotProps={{ textarea: { 'data-testid': 'oauth-client-edit-uris-input' } }}
                />
                <FormHelperText>One absolute URL per line, matched exactly.</FormHelperText>
              </FormControl>

              <FormControl>
                <FormLabel>Post-logout redirect URIs</FormLabel>
                <Textarea
                  minRows={1}
                  value={editForm.postLogoutRedirectUris}
                  onChange={e => setEditForm(f => f && { ...f, postLogoutRedirectUris: e.target.value })}
                  slotProps={{ textarea: { 'data-testid': 'oauth-client-edit-post-logout-uris-input' } }}
                />
                <FormHelperText>Optional. Same rules as redirect URIs.</FormHelperText>
              </FormControl>

              <FormControl>
                <FormLabel>Scopes</FormLabel>
                <Stack spacing={0.75}>
                  {[...OAUTH_CLIENT_SCOPES, ...editTarget.allowedScopes.filter(s => !isOAuthClientScope(s))].map(
                    scope => {
                      const checked = editForm.scopes.includes(scope);
                      const optInBlocked =
                        isOptInScope(scope) &&
                        !checked &&
                        !(editForm.federated.enabled && editTarget.clientType === 'relying-party');
                      return (
                        <Checkbox
                          key={scope}
                          label={scope}
                          checked={checked}
                          disabled={scope === 'openid' || optInBlocked}
                          onChange={e => toggleEditScope(scope, e.target.checked)}
                          slotProps={{ input: { 'data-testid': `oauth-client-edit-scope-${scope}` } }}
                        />
                      );
                    }
                  )}
                </Stack>
                <FormHelperText>
                  Opt-in scopes need a federated relying-party client. Removing a scope takes effect for every user of
                  this client.
                </FormHelperText>
              </FormControl>

              <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <Box>
                  <FormLabel>Federated trust</FormLabel>
                  <FormHelperText sx={{ mt: 0 }}>
                    Lets the app mint per-user AI keys via /api/oauth/ai-token. Turning it on ticks ai:generate and
                    me:read.
                  </FormHelperText>
                  {writeBlocked && (
                    <FormHelperText sx={{ mt: 0 }} data-testid="oauth-client-edit-federated-blocked">
                      Only full administrators can change federated trust.
                    </FormHelperText>
                  )}
                </Box>
                <Switch
                  checked={editForm.federated.enabled}
                  disabled={!canEditFederation}
                  onChange={e => toggleEditFederated(e.target.checked)}
                  slotProps={{ input: { 'data-testid': 'oauth-client-edit-federated-switch' } }}
                />
              </FormControl>

              {editForm.federated.enabled && (
                <FederatedTrustFields
                  value={editForm.federated}
                  onChange={setEditFederated}
                  testIdPrefix="oauth-client-edit-federated"
                  disabled={!canEditFederation}
                  audiencePlaceholder="Defaults to this client_id"
                />
              )}

              {editForm.federated.enabled && (
                <UnpaidAccountsToggle
                  checked={editForm.unpaidAccountsAllowed}
                  onChange={unpaidAccountsAllowed => setEditForm(f => f && { ...f, unpaidAccountsAllowed })}
                  testid="oauth-client-edit-unpaid-accounts-switch"
                />
              )}

              {editForm.federated.enabled && (
                <UnpaidAccountLimitsFields
                  value={editForm.unpaidLimits}
                  onChange={setEditUnpaidLimits}
                  stored={editTarget.unpaidAccountLimits}
                  unpaidAllowed={editForm.unpaidAccountsAllowed}
                />
              )}

              <FormControl>
                <FormLabel>Overwatch product</FormLabel>
                <Input
                  value={editForm.overwatchProductId}
                  placeholder="None"
                  onChange={e => setEditForm(f => f && { ...f, overwatchProductId: e.target.value })}
                  slotProps={{ input: { 'data-testid': 'oauth-client-edit-overwatch-product-input' } }}
                />
                <FormHelperText>
                  An account created to sign in to this client is credited to this Overwatch product, and so are its
                  payments. Empty credits no product.
                </FormHelperText>
              </FormControl>
            </Stack>
          )}
          {formError && (
            <Alert color="danger" variant="soft" data-testid="oauth-client-edit-error">
              {formError}
            </Alert>
          )}
          <Stack direction="row" justifyContent="flex-end" spacing={1} sx={{ mt: 1 }}>
            <Button
              variant="plain"
              color="neutral"
              disabled={editMutation.isPending}
              onClick={() => setEditTarget(null)}
            >
              Cancel
            </Button>
            {editTarget && editForm && (
              <Button
                loading={editMutation.isPending}
                disabled={unpaidLimitsInvalid}
                onClick={() => saveEdit(editTarget, editForm)}
                data-testid="oauth-client-edit-save-btn"
              >
                Save changes
              </Button>
            )}
          </Stack>
        </DialogContent>
      </AdminDialog>

      <AdminDialog
        open={!!narrowing}
        onClose={() => !editMutation.isPending && setNarrowing(null)}
        closeDisabled={editMutation.isPending}
        role="alertdialog"
        title={narrowing?.removed.length ? 'Remove scopes' : 'Turn off federation'}
        data-testid="oauth-client-edit-narrow-modal"
      >
        <DialogContent>
          <Stack direction="row" spacing={0.5} sx={{ flexWrap: 'wrap' }}>
            {narrowing?.removed.map(scope => (
              <Chip key={scope} size="sm" variant="soft" color="neutral">
                {scope}
              </Chip>
            ))}
          </Stack>
          {!!narrowing?.removed.length && (
            <Typography level="body-sm" sx={{ mt: 1 }}>
              Apps that still request a removed scope get invalid_scope at /authorize, for every user. Grants users
              already approved are kept, but ai-token and federated-admin calls that need a removed scope fail with
              invalid_scope, because the client no longer has it.
            </Typography>
          )}
          {narrowing?.dropsTrust && (
            <Typography level="body-sm" sx={{ mt: 1 }}>
              Removing the trust config stops the AI-token exchange for every user of this client (403).
            </Typography>
          )}
          <Stack direction="row" justifyContent="flex-end" spacing={1} sx={{ mt: 2 }}>
            <Button
              variant="plain"
              color="neutral"
              disabled={editMutation.isPending}
              onClick={() => setNarrowing(null)}
            >
              Cancel
            </Button>
            <Button
              loading={editMutation.isPending}
              onClick={() =>
                editTarget && narrowing && editMutation.mutate({ client: editTarget, payload: narrowing.payload })
              }
              data-testid="oauth-client-edit-narrow-confirm-btn"
            >
              {narrowing?.removed.length ? 'Remove scopes' : 'Turn off federation'}
            </Button>
          </Stack>
        </DialogContent>
      </AdminDialog>

      {/* Both endpoints are audited but take no reason, so the dialogs collect one without sending it. */}
      {rotateTarget && (
        <ActionDialog
          open
          onClose={() => setRotateTarget(null)}
          title="Rotate client secret"
          description={
            <>
              Generate a new secret for <b>{rotateTarget.name}</b>? The current secret stops working immediately, so the
              app cannot sign users in until it is updated with the new one.
            </>
          }
          reasonPresets={ADMIN_REASON_PRESETS.oauthClientRotate}
          reasonAudited={false}
          tone="danger"
          confirmLabel="Rotate secret"
          pending={rotateMutation.isPending}
          onConfirm={() => rotateMutation.mutate(rotateTarget)}
          data-testid="oauth-client-rotate-modal"
          testIds={{ confirm: 'oauth-client-rotate-confirm-btn' }}
        />
      )}

      {deactivateTarget && (
        <ActionDialog
          open
          onClose={() => setDeactivateTarget(null)}
          title="Deactivate client"
          description={
            <>
              Deactivate <b>{deactivateTarget.name}</b>? It can no longer start sign-ins or exchange codes for tokens
              until it is reactivated.{' '}
              {deactivateTarget.clientType === 'first-party'
                ? 'Sessions it already created are not ended.'
                : 'Access tokens it already issued stay valid until they expire.'}{' '}
              Nothing is deleted.
            </>
          }
          reasonPresets={ADMIN_REASON_PRESETS.oauthClientDeactivate}
          reasonAudited={false}
          tone="danger"
          confirmLabel="Deactivate client"
          pending={activeMutation.isPending}
          onConfirm={() => activeMutation.mutate({ client: deactivateTarget, isActive: false })}
          data-testid="oauth-client-deactivate-modal"
          testIds={{ confirm: 'oauth-client-deactivate-confirm-btn' }}
        />
      )}

      {secretResult && (
        <SecretModal
          result={secretResult.result}
          rotated={secretResult.rotated}
          onClose={() => {
            setSecretResult(null);
            createMutation.reset();
            rotateMutation.reset();
          }}
        />
      )}
    </Stack>
  );
}
