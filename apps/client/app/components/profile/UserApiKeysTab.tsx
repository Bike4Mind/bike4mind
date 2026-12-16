import {
  useGetUserApiKeys,
  useCreateUserApiKey,
  useRotateUserApiKey,
  useRevokeUserApiKey,
  useDeleteUserApiKey,
  useBillingOrganizations,
  useApiKeyEligibility,
  useRotateCallbackSigningSecret,
  useSetApiKeyMonthlySpendCap,
  CreateUserApiKeyRequest,
  CreateUserApiKeyResponse,
} from '@client/app/hooks/data/userApiKeys';
import { useTheme } from '@mui/joy';
import {
  Box,
  Checkbox,
  CircularProgress,
  Table,
  Typography,
  Button,
  Chip,
  Tooltip,
  IconButton,
  Modal,
  ModalDialog,
  FormControl,
  FormLabel,
  Input,
  Stack,
  Select,
  Option,
  Alert,
  Tabs,
  TabList,
  Tab,
  TabPanel,
  Card,
  CardContent,
  Sheet,
  Accordion,
  AccordionGroup,
  AccordionSummary,
  AccordionDetails,
  Link,
} from '@mui/joy';
import CheckIcon from '@mui/icons-material/Check';
import RefreshIcon from '@mui/icons-material/Refresh';
import {
  buildHostedMcpClaudeCodeSnippet,
  HOSTED_MCP_CLAUDE_CODE_HINT,
} from '@client/app/components/ProfileModal/agentConnectPrompts';
import { cardSurfaceSx, hairlineBorderColor, tableHeaderSx } from '@client/app/components/ProfileModal/settingsStyles';
import { ScopeEndpointList } from '@client/app/components/profile/ScopeEndpointList';
import AddIcon from '@mui/icons-material/Add';
import RotateLeftIcon from '@mui/icons-material/RotateLeft';
import BlockIcon from '@mui/icons-material/Block';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import SavingsOutlinedIcon from '@mui/icons-material/SavingsOutlined';
import CopyIcon from '@mui/icons-material/ContentCopy';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import WarningIcon from '@mui/icons-material/Warning';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import {
  IUserApiKeyDocument,
  IUserApiKeyListItem,
  ApiKeyScope,
  ApiKeyScopeValue,
  CONFINED_API_KEY_SCOPE_FAMILIES,
  getMeContract,
  getCreditBalanceContract,
  listModelsContract,
  listFilesContract,
  listProjectsContract,
  listAgentsContract,
  listDataLakesContract,
  listFunctionsContract,
  API_KEY_RATE_LIMIT_DEFAULTS,
  MCP_API_KEY_DEFAULT_TTL_DAYS,
  MCP_API_KEY_RATE_LIMIT_DEFAULTS,
  MCP_API_KEY_SCOPES,
  MCP_OPT_IN_API_KEY_SCOPES,
  isBuiltInApiKeyScope,
  type ApiKeyExposureCeiling,
  creditsSpentInPeriod,
  monthlySpendPeriod,
} from '@bike4mind/common';
import {
  EXPLICIT_ONLY_API_KEY_SCOPES,
  findApiKeyScopeOption,
  type ApiKeyScopeOption,
} from '@bike4mind/server-utils/app/constants/apiKeyScopes';
import { useGenericApiKeyScopes } from '@client/app/hooks/useGenericApiKeyScopes';
import { EXPOSURE_CEILING_OPTIONS } from '@client/app/utils/exposureCeilingOptions';
import { useCallableFunctionsEnabled } from '@client/app/hooks/data/callableFunctions';
import { isRevoked, revocationTooltip } from '@client/app/utils/apiKeyRevocation';
import { ExternalLinks } from '@client/app/utils/externalLinks';
import ConfirmationModal from '@client/app/components/common/ConfirmationModal';
import MonthlySpendCapModal, { formatMonthlySpend } from '@client/app/components/profile/MonthlySpendCapModal';
import { toast } from 'sonner';
import { useMemo, useState } from 'react';
import { useCopyToClipboard } from '@client/app/hooks/useCopyToClipboard';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { styled, alpha } from '@mui/system';

dayjs.extend(relativeTime);

/** The key's settled spend in the current UTC month (its meter reads 0 once the month turns over). */
const monthSpentCredits = (key: IUserApiKeyDocument): number =>
  creditsSpentInPeriod(key.usage?.monthSpend, monthlySpendPeriod(new Date()));

const StyledTab = styled(Tab)(({ theme }) => ({
  borderBottomLeftRadius: '0',
  borderBottomRightRadius: '0',
  flexShrink: 0,
  whiteSpace: 'nowrap',
  '&:hover:not([aria-selected="true"])': {
    backgroundColor: `${theme.palette.notebooklist.hoverBg} !important`,
    '& .MuiTypography-root': {
      opacity: 1,
    },
  },
  '& .MuiTypography-root': {
    opacity: 0.7,
  },
  '&[aria-selected="true"] .MuiTypography-root': {
    opacity: 1,
  },
}));

// Scope presentation model for the New-Key modal, derived from the viewer's
// generic scopes (useGenericApiKeyScopes) by parsing the resource:action convention, so new
// generic-flow scopes surface here automatically (embed:chat is excluded - see below).

const RESOURCE_LABELS: Record<string, string> = {
  notebooks: 'Notebooks',
  files: 'Files',
  projects: 'Projects',
  ai: 'AI',
  'marketing-reports': 'Marketing Reports',
  me: 'Account',
  'api-keys': 'API Keys',
};

const ACTION_LABELS: Record<string, string> = {
  read: 'Read',
  write: 'Write',
  generate: 'Generate',
  chat: 'Chat',
  compute: 'Compute',
  manage: 'Manage',
};

const humanize = (s: string) =>
  s
    .split('-')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

// A contributed row names its product in a "<Product>: <Action>" label, which keeps the
// product's own casing that humanize() would lose.
const contributedResourceLabel = (scope: ApiKeyScopeOption): string | undefined => {
  if (isBuiltInApiKeyScope(scope.value)) return undefined;
  const sep = scope.label.indexOf(': ');
  return sep > 0 ? scope.label.slice(0, sep).trim() || undefined : undefined;
};

interface ScopeGroup {
  resource: string;
  resourceLabel: string;
  scopes: {
    value: ApiKeyScopeValue;
    actionLabel: string;
    description: string;
    isMutating: boolean;
  }[];
}

type PresetId = 'read' | 'readwrite' | 'full';

interface ScopeModel {
  scopeValues: ApiKeyScopeValue[];
  groups: ScopeGroup[];
  presetScopes: Record<PresetId, ApiKeyScopeValue[]>;
}

// Built from the viewer's generic-flow scopes, not a module constant, so the "full"
// preset can never grant a premium scope the viewer is not entitled to see.
const buildScopeModel = (scopes: ApiKeyScopeOption[]): ScopeModel => {
  const groups = new Map<string, ScopeGroup>();
  for (const scope of scopes) {
    const [resource, action = ''] = scope.value.split(':');
    if (!groups.has(resource)) {
      groups.set(resource, {
        resource,
        resourceLabel: RESOURCE_LABELS[resource] ?? contributedResourceLabel(scope) ?? humanize(resource),
        scopes: [],
      });
    }
    groups.get(resource)!.scopes.push({
      value: scope.value,
      actionLabel: ACTION_LABELS[action] ?? humanize(action),
      description: scope.description,
      isMutating: action !== 'read',
    });
  }

  const scopeValues = scopes.map(s => s.value);
  const readScopes = scopeValues.filter(value => value.endsWith(':read'));
  // Publishing to the Skill Market is outward-facing, so it is never implied by a preset short of Full access.
  const writeScopes = scopeValues.filter(value => value.endsWith(':write') && value !== ApiKeyScope.SKILLS_WRITE);
  return {
    scopeValues,
    groups: [...groups.values()],
    presetScopes: {
      read: readScopes,
      readwrite: [...readScopes, ...writeScopes],
      full: scopeValues.filter(value => !EXPLICIT_ONLY_API_KEY_SCOPES.has(value)),
    },
  };
};

const PRESETS: { id: PresetId; label: string; description: string }[] = [
  { id: 'read', label: 'Read-only', description: 'View-only access to all resources. Safe default.' },
  { id: 'readwrite', label: 'Read & write', description: 'View and modify your data.' },
  { id: 'full', label: 'Full access', description: 'Everything, including AI generation & chat.' },
];

const sameScopeSet = (a: ApiKeyScopeValue[], b: ApiKeyScopeValue[]) =>
  a.length === b.length && a.every(x => b.includes(x));

// Confined, so it is an access level of its own: a functions key carries no scope but these two.
const FUNCTIONS_SCOPE_OPTION = findApiKeyScopeOption(ApiKeyScope.FUNCTIONS_INVOKE);
const FUNCTIONS_SCOPES: readonly ApiKeyScopeValue[] =
  CONFINED_API_KEY_SCOPE_FAMILIES.find(family => family.includes(ApiKeyScope.FUNCTIONS_INVOKE)) ?? [];

// An MCP key is confined too: functions, lake search and AI scopes are opt-in.
const MCP_OPT_IN_SCOPES: readonly ApiKeyScopeValue[] = [...FUNCTIONS_SCOPES, ApiKeyScope.DATALAKE_QUERY];
const MCP_SCOPES: readonly ApiKeyScopeValue[] = MCP_API_KEY_SCOPES.filter(
  scope => !MCP_OPT_IN_SCOPES.includes(scope) && !MCP_OPT_IN_API_KEY_SCOPES.includes(scope)
);
const MCP_OPT_IN_SCOPE_NAMES: readonly string[] = MCP_OPT_IN_API_KEY_SCOPES;
const MCP_OPT_IN_LABELS: Record<string, string> = {
  [ApiKeyScope.AI_CHAT]: 'Also use AI chat (chat turns in your notebooks; uses credits)',
  [ApiKeyScope.AI_GENERATE]: 'Also use AI generation (images, video, music and audio; uses credits)',
  [ApiKeyScope.SKILLS_WRITE]:
    "Also read and update your skills, and submit new Skill Market versions. A clean version goes live to the listing's audience at once. The exposure ceiling below limits which skills and listings the key can change or share.",
  [ApiKeyScope.WRITE_NOTEBOOKS]:
    'Also create, rename, clone, share and delete your notebooks (one at a time, each delete waiting for your approval), and create, edit and delete your artifacts. The exposure ceiling below limits sharing.',
  [ApiKeyScope.WRITE_FILES]: 'Also upload, change and delete files in your library',
  [ApiKeyScope.READ_PROJECTS]: 'Also read your projects, with their members and invites',
  [ApiKeyScope.WRITE_PROJECTS]:
    'Also create, change, share and delete your projects. The exposure ceiling below limits sharing.',
  [ApiKeyScope.DATALAKE_WRITE]:
    'Also create, change and delete data lakes you can edit and their files, connect and sync GitHub repos and Google Drive folders into them, and manage their research: configure it, start runs (uses credits) and decide proposals. The key adds files only to lakes you own, and an add to a lake others can read waits for your approval.',
  [ApiKeyScope.READ_AGENTS]:
    'Also list your agents. With AI chat, the key can run them; a run that needs web or other outbound tools waits for your approval.',
  [ApiKeyScope.BOB_READ]: 'Also read your Bob reports and the runs you have left',
  [ApiKeyScope.BOB_RUN]:
    'Also start Bob site reads, comparisons and re-checks. Each read uses credits and publishes its report as you.',
};

const isFunctionsOnly = (scopes: ApiKeyScopeValue[]) =>
  scopes.includes(ApiKeyScope.FUNCTIONS_INVOKE) && scopes.every(scope => FUNCTIONS_SCOPES.includes(scope));

interface NewKeyModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess: (result: CreateUserApiKeyResponse) => void;
}

function NewKeyModal({ open, onClose, onSuccess }: NewKeyModalProps) {
  const genericScopes = useGenericApiKeyScopes();
  const scopeModel = useMemo(() => buildScopeModel(genericScopes), [genericScopes]);
  const [formData, setFormData] = useState<CreateUserApiKeyRequest>({
    name: '',
    scopes: [...scopeModel.presetScopes.read],
    rateLimit: {
      requestsPerMinute: 60,
      requestsPerDay: 1000,
    },
  });
  const [expirationDays, setExpirationDays] = useState<string>('never');
  const [editedRateLimits, setEditedRateLimits] = useState({ requestsPerMinute: false, requestsPerDay: false });

  // Scope access (a contributed row's requiredEntitlement, via the entitlement fetch) can
  // resolve after mount or be revoked mid-session, so re-seed the selection whenever the
  // offered scopes change: a preset selection follows its preset into the new model, and a
  // custom one keeps the user's picks minus any scope no longer offered, so a hidden scope
  // can't be submitted. An MCP or functions-only selection is kept as is: the functions scopes
  // sit outside the offered model, and no MCP scope is gated.
  const [seededModel, setSeededModel] = useState(scopeModel);
  if (seededModel !== scopeModel) {
    const previousModel = seededModel;
    setSeededModel(scopeModel);
    setFormData(fd => {
      if (fd.explicitScopeOnly || isFunctionsOnly(fd.scopes)) return fd;
      const presetId = PRESETS.find(p => sameScopeSet(fd.scopes, previousModel.presetScopes[p.id]))?.id;
      const scopes = presetId
        ? [...scopeModel.presetScopes[presetId]]
        : fd.scopes.filter(scope => scopeModel.scopeValues.includes(scope));
      return { ...fd, scopes };
    });
  }

  const { data: billingOrgs } = useBillingOrganizations();
  const canBillOrg = (billingOrgs?.length ?? 0) > 0;
  const { data: eligibility } = useApiKeyEligibility();

  const createMutation = useCreateUserApiKey({
    onSuccess: result => {
      onSuccess(result);
      onClose();
      resetForm();
    },
  });

  const resetForm = () => {
    setFormData({
      name: '',
      scopes: [...scopeModel.presetScopes.read],
      rateLimit: {
        requestsPerMinute: 60,
        requestsPerDay: 1000,
      },
    });
    setExpirationDays('never');
    setEditedRateLimits({ requestsPerMinute: false, requestsPerDay: false });
  };

  const handleSubmit = () => {
    const submitData: CreateUserApiKeyRequest = {
      ...formData,
      expiresAt: expirationDays === 'never' ? undefined : dayjs().add(parseInt(expirationDays), 'days').toDate(),
    };
    createMutation.mutate(submitData);
  };

  const functionsOffered = useCallableFunctionsEnabled() && FUNCTIONS_SCOPE_OPTION !== undefined;
  const mcpKey = formData.explicitScopeOnly === true;
  const functionsOnly = !mcpKey && isFunctionsOnly(formData.scopes);
  const activePreset = mcpKey
    ? undefined
    : PRESETS.find(p => sameScopeSet(formData.scopes, scopeModel.presetScopes[p.id]))?.id;
  const isCustom = !activePreset && !functionsOnly && !mcpKey;

  // Switching key kind moves each ceiling to the new kind's default, unless the user already changed it.
  const swapRateDefaults = (
    rateLimit: CreateUserApiKeyRequest['rateLimit'],
    to: typeof API_KEY_RATE_LIMIT_DEFAULTS
  ) => ({
    requestsPerMinute: editedRateLimits.requestsPerMinute
      ? (rateLimit?.requestsPerMinute ?? to.requestsPerMinute)
      : to.requestsPerMinute,
    requestsPerDay: editedRateLimits.requestsPerDay
      ? (rateLimit?.requestsPerDay ?? to.requestsPerDay)
      : to.requestsPerDay,
  });
  const leaveMcp = (fd: CreateUserApiKeyRequest): CreateUserApiKeyRequest => {
    if (!fd.explicitScopeOnly) return fd;
    const { explicitScopeOnly: _flag, exposureCeiling: _ceiling, ...rest } = fd;
    return {
      ...rest,
      rateLimit: swapRateDefaults(fd.rateLimit, API_KEY_RATE_LIMIT_DEFAULTS),
    };
  };
  const applyPreset = (id: PresetId) =>
    setFormData(fd => ({ ...leaveMcp(fd), scopes: [...scopeModel.presetScopes[id]] }));
  const applyFunctions = () => setFormData(fd => ({ ...leaveMcp(fd), scopes: [ApiKeyScope.FUNCTIONS_INVOKE] }));
  // Scopes the account is not offered are left out, so a hidden scope can't be submitted.
  const applyMcp = () => {
    // Re-clicking the active chip must not discard ticked scopes, the ceiling or the chosen expiry.
    if (mcpKey) return;
    setFormData(fd => ({
      ...fd,
      scopes: MCP_SCOPES.filter(scope => scopeModel.scopeValues.includes(scope)),
      explicitScopeOnly: true,
      organizationId: undefined,
      exposureCeiling: 'private',
      // An MCP key is charged once per tool call, so it starts with higher ceilings than an ordinary key.
      rateLimit: swapRateDefaults(fd.rateLimit, MCP_API_KEY_RATE_LIMIT_DEFAULTS),
    }));
    setExpirationDays(String(MCP_API_KEY_DEFAULT_TTL_DAYS));
  };

  const toggleScope = (value: ApiKeyScopeValue) =>
    setFormData(fd => ({
      ...fd,
      scopes: fd.scopes.includes(value) ? fd.scopes.filter(s => s !== value) : [...fd.scopes, value],
    }));

  // A refusal covers personal keys; an org-billed key still passes unless the access switch refuses that org.
  const refusedOrgIds = eligibility?.refusedOrgIds ?? [];
  const blockedByGate =
    eligibility?.canCreate === false && (!formData.organizationId || refusedOrgIds.includes(formData.organizationId));
  const someOrgAdmitted = (billingOrgs ?? []).some(org => !refusedOrgIds.includes(org.id));
  const canSubmit =
    !!formData.name.trim() && formData.scopes.length > 0 && !blockedByGate && (!functionsOnly || functionsOffered);

  return (
    <Modal open={open} onClose={onClose} className="project-api-keys-modal">
      <ModalDialog
        size="lg"
        sx={{ width: '600px', maxWidth: '95vw', maxHeight: '90vh', overflow: 'auto' }}
        className="project-api-keys-modal-dialog"
      >
        <Typography level="h4" className="project-api-keys-modal-title">
          Create New API Key
        </Typography>
        <Typography level="body-sm" sx={{ color: 'text.tertiary', mt: 0.5, mb: 2 }}>
          Starts with read-only access. Add more only if you need it.
        </Typography>

        <Stack spacing={2.5} className="project-api-keys-modal-content">
          {blockedByGate && (
            <Alert color="warning" variant="soft" data-testid="api-key-gate-alert">
              {canBillOrg && someOrgAdmitted && !mcpKey
                ? `${eligibility?.message} You can still create a key billed to an organization you manage.`
                : eligibility?.message}
            </Alert>
          )}

          <FormControl required className="project-api-keys-name-control">
            <FormLabel className="project-api-keys-name-label">Name</FormLabel>
            <Input
              autoFocus
              placeholder="e.g., Production API, CI/CD Pipeline"
              value={formData.name}
              onChange={e => setFormData({ ...formData, name: e.target.value })}
              data-testid="api-key-name-input"
              className="project-api-keys-name-input"
            />
          </FormControl>

          {canBillOrg && (
            <FormControl className="project-api-keys-billing-control">
              <FormLabel>Bill usage to</FormLabel>
              <Select
                value={formData.organizationId ?? 'personal'}
                disabled={mcpKey}
                onChange={(_, value) =>
                  setFormData(fd => ({
                    ...fd,
                    organizationId: value && value !== 'personal' ? (value as string) : undefined,
                  }))
                }
                data-testid="api-key-billing-select"
              >
                <Option value="personal">Personal (your credits)</Option>
                {billingOrgs?.map(org => (
                  <Option
                    key={org.id}
                    value={org.id}
                    disabled={eligibility?.canCreate === false && refusedOrgIds.includes(org.id)}
                  >
                    {org.name} (organization credits)
                  </Option>
                ))}
              </Select>
              <Typography level="body-xs" sx={{ color: 'text.tertiary', mt: 0.5 }}>
                {formData.organizationId
                  ? "This key's AI usage will debit the organization's shared credit pool."
                  : 'This key bills your personal credit balance.'}
              </Typography>
            </FormControl>
          )}

          <FormControl className="project-api-keys-access-level-control">
            <FormLabel>Access level</FormLabel>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
              {PRESETS.map(preset => {
                const selected = activePreset === preset.id;
                return (
                  <Tooltip key={preset.id} title={preset.description} variant="soft" size="sm">
                    <Chip
                      variant={selected ? 'solid' : 'outlined'}
                      color={selected ? 'primary' : 'neutral'}
                      startDecorator={selected ? <CheckIcon sx={{ fontSize: 14 }} /> : undefined}
                      onClick={() => applyPreset(preset.id)}
                      slotProps={{ action: { 'aria-pressed': selected } }}
                      data-testid={`api-key-preset-${preset.id}`}
                      sx={{ '--Chip-radius': '8px', py: 0.5, px: 1.25 }}
                    >
                      {preset.label}
                    </Chip>
                  </Tooltip>
                );
              })}
              {functionsOffered && (
                <Tooltip title={FUNCTIONS_SCOPE_OPTION?.description} variant="soft" size="sm">
                  <Chip
                    variant={functionsOnly ? 'solid' : 'outlined'}
                    color={functionsOnly ? 'primary' : 'neutral'}
                    startDecorator={functionsOnly ? <CheckIcon sx={{ fontSize: 14 }} /> : undefined}
                    onClick={applyFunctions}
                    slotProps={{ action: { 'aria-pressed': functionsOnly } }}
                    data-testid="api-key-preset-functions"
                    sx={{ '--Chip-radius': '8px', py: 0.5, px: 1.25 }}
                  >
                    {FUNCTIONS_SCOPE_OPTION?.label}
                  </Chip>
                </Tooltip>
              )}
              <Tooltip
                title="For MCP clients. Works only on endpoints that name a permission the key holds, and expires."
                variant="soft"
                size="sm"
              >
                <Chip
                  variant={mcpKey ? 'solid' : 'outlined'}
                  color={mcpKey ? 'primary' : 'neutral'}
                  startDecorator={mcpKey ? <CheckIcon sx={{ fontSize: 14 }} /> : undefined}
                  onClick={applyMcp}
                  slotProps={{ action: { 'aria-pressed': mcpKey } }}
                  data-testid="api-key-preset-mcp"
                  sx={{ '--Chip-radius': '8px', py: 0.5, px: 1.25 }}
                >
                  MCP
                </Chip>
              </Tooltip>
              {isCustom && (
                <Chip variant="solid" color="warning" sx={{ '--Chip-radius': '8px' }}>
                  Custom
                </Chip>
              )}
            </Box>
          </FormControl>

          {mcpKey ? (
            <Sheet variant="outlined" sx={{ borderRadius: 'md', px: 1.5, py: 1.25 }} data-testid="api-key-mcp-summary">
              <Typography level="title-sm">MCP</Typography>
              <Typography level="body-sm" sx={{ color: 'text.secondary', mt: 0.5 }}>
                Holds{' '}
                {formData.scopes
                  .filter(scope => !MCP_OPT_IN_SCOPES.includes(scope) && !MCP_OPT_IN_SCOPE_NAMES.includes(scope))
                  .join(', ')}
                . Works only on endpoints that name one of its permissions, and expires.
                {formData.scopes.includes(ApiKeyScope.READ_NOTEBOOKS) &&
                  ' Searching notebooks with a query spends credits.'}
              </Typography>
              {MCP_OPT_IN_API_KEY_SCOPES.filter(scope => scopeModel.scopeValues.includes(scope)).map(scope => (
                <Checkbox
                  key={scope}
                  size="sm"
                  sx={{ mt: 1, display: 'flex' }}
                  label={MCP_OPT_IN_LABELS[scope]}
                  checked={formData.scopes.includes(scope)}
                  onChange={() => toggleScope(scope)}
                  data-testid={`api-key-mcp-${scope.replace(':', '-')}-checkbox`}
                />
              ))}
              {functionsOffered &&
                FUNCTIONS_SCOPES.map(scope => (
                  <Checkbox
                    key={scope}
                    size="sm"
                    sx={{ mt: 1, display: 'flex' }}
                    label={
                      scope === ApiKeyScope.FUNCTIONS_INVOKE
                        ? 'Also call your functions'
                        : 'Also write, test, promote and share your functions (each delete waiting for your approval)'
                    }
                    checked={formData.scopes.includes(scope)}
                    onChange={() => toggleScope(scope)}
                    data-testid={`api-key-mcp-${scope.replace(':', '-')}-checkbox`}
                  />
                ))}
              {scopeModel.scopeValues.includes(ApiKeyScope.DATALAKE_QUERY) && (
                <Checkbox
                  size="sm"
                  sx={{ mt: 1, display: 'flex' }}
                  label="Also search your data lakes (spends credits)"
                  checked={formData.scopes.includes(ApiKeyScope.DATALAKE_QUERY)}
                  onChange={() => toggleScope(ApiKeyScope.DATALAKE_QUERY)}
                  data-testid="api-key-mcp-datalake-query-checkbox"
                />
              )}
              <FormControl sx={{ mt: 1.5 }}>
                <FormLabel>Exposure ceiling</FormLabel>
                <Select
                  value={formData.exposureCeiling ?? 'private'}
                  onChange={(_, value) =>
                    setFormData(fd => ({ ...fd, exposureCeiling: (value as ApiKeyExposureCeiling) ?? 'private' }))
                  }
                  data-testid="api-key-exposure-ceiling-select"
                >
                  {EXPOSURE_CEILING_OPTIONS.map(option => (
                    <Option key={option.value} value={option.value}>
                      {option.label}
                    </Option>
                  ))}
                </Select>
                <Typography level="body-xs" sx={{ color: 'text.tertiary', mt: 0.5 }}>
                  The widest audience this key may publish or share to. It cannot be changed later.
                </Typography>
              </FormControl>
            </Sheet>
          ) : functionsOnly ? (
            <Sheet
              variant="outlined"
              sx={{ borderRadius: 'md', px: 1.5, py: 1.25 }}
              data-testid="api-key-functions-summary"
            >
              <Typography level="title-sm">Functions</Typography>
              <Typography level="body-sm" sx={{ color: 'text.secondary', mt: 0.5 }}>
                Lists, reads, and calls your live functions, and nothing else. A Functions key holds no other
                permission.
              </Typography>
              <Checkbox
                size="sm"
                sx={{ mt: 1 }}
                label="Also write, test, promote, and share your functions"
                checked={formData.scopes.includes(ApiKeyScope.FUNCTIONS_AUTHOR)}
                onChange={() => toggleScope(ApiKeyScope.FUNCTIONS_AUTHOR)}
                data-testid="api-key-functions-author-checkbox"
              />
            </Sheet>
          ) : (
            <Box className="project-api-keys-scopes-control">
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                <Typography level="title-sm">Permissions</Typography>
                <Typography level="body-xs" sx={{ color: 'text.tertiary' }}>
                  {formData.scopes.length} of {scopeModel.scopeValues.length} enabled
                </Typography>
              </Box>
              <Sheet variant="outlined" sx={{ borderRadius: 'md', overflow: 'hidden' }}>
                {scopeModel.groups.map((group, i) => (
                  <Box
                    key={group.resource}
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 1,
                      px: 1.5,
                      py: 1.25,
                      borderTop: i === 0 ? 'none' : '1px solid',
                      borderColor: 'divider',
                    }}
                    className="project-api-keys-scope-item"
                  >
                    <Typography level="title-sm">{group.resourceLabel}</Typography>
                    <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      {group.scopes.map(scope => {
                        const selected = formData.scopes.includes(scope.value);
                        return (
                          <Tooltip key={scope.value} title={scope.description} variant="soft" size="sm">
                            <Chip
                              variant={selected ? 'solid' : 'outlined'}
                              color={selected ? (scope.isMutating ? 'warning' : 'success') : 'neutral'}
                              startDecorator={selected ? <CheckIcon sx={{ fontSize: 14 }} /> : undefined}
                              onClick={() => toggleScope(scope.value)}
                              slotProps={{
                                action: {
                                  'aria-pressed': selected,
                                  'aria-label': `${group.resourceLabel}: ${scope.actionLabel}`,
                                },
                              }}
                              data-testid={`api-key-scope-${scope.value}`}
                              className="project-api-keys-scope-checkbox"
                              sx={{ '--Chip-radius': '8px' }}
                            >
                              {scope.actionLabel}
                            </Chip>
                          </Tooltip>
                        );
                      })}
                    </Box>
                  </Box>
                ))}
              </Sheet>
            </Box>
          )}

          <AccordionGroup sx={{ '--Accordion-gap': '0px' }} className="project-api-keys-advanced">
            <Accordion>
              <AccordionSummary>
                <Typography level="title-sm">Advanced settings</Typography>
              </AccordionSummary>
              <AccordionDetails>
                <Stack spacing={2} sx={{ pt: 1 }}>
                  <FormControl className="project-api-keys-expiration-control">
                    <FormLabel className="project-api-keys-expiration-label">Expiration</FormLabel>
                    <Select
                      value={expirationDays}
                      onChange={(_, value) => setExpirationDays(value as string)}
                      className="project-api-keys-expiration-select"
                      data-testid="api-key-expiration-select"
                    >
                      <Option value="30">30 days</Option>
                      <Option value="90">90 days</Option>
                      <Option value="180">180 days</Option>
                      <Option value="365">1 year</Option>
                      {!mcpKey && <Option value="never">Never expires</Option>}
                    </Select>
                  </FormControl>

                  <Box className="project-api-keys-rate-limits-container">
                    <Typography level="title-sm" mb={1} className="project-api-keys-rate-limits-title">
                      Rate Limits
                    </Typography>
                    <Stack direction="row" spacing={2} className="project-api-keys-rate-limits-row">
                      <FormControl sx={{ flex: 1 }} className="project-api-keys-rate-limit-control">
                        <FormLabel className="project-api-keys-rate-limit-label">Requests per minute</FormLabel>
                        <Input
                          type="number"
                          data-testid="api-key-rate-per-minute-input"
                          value={formData.rateLimit?.requestsPerMinute}
                          onChange={e => {
                            const val = parseInt(e.target.value);
                            if (!isNaN(val) && val >= 0) {
                              setEditedRateLimits(edited => ({ ...edited, requestsPerMinute: true }));
                              setFormData({
                                ...formData,
                                rateLimit: { ...formData.rateLimit!, requestsPerMinute: val },
                              });
                            }
                          }}
                          className="project-api-keys-rate-limit-input"
                        />
                      </FormControl>
                      <FormControl sx={{ flex: 1 }}>
                        <FormLabel>Requests per day</FormLabel>
                        <Input
                          type="number"
                          data-testid="api-key-rate-per-day-input"
                          value={formData.rateLimit?.requestsPerDay}
                          onChange={e => {
                            const val = parseInt(e.target.value);
                            if (!isNaN(val) && val >= 0) {
                              setEditedRateLimits(edited => ({ ...edited, requestsPerDay: true }));
                              setFormData({
                                ...formData,
                                rateLimit: { ...formData.rateLimit!, requestsPerDay: val },
                              });
                            }
                          }}
                        />
                      </FormControl>
                    </Stack>
                  </Box>
                </Stack>
              </AccordionDetails>
            </Accordion>
          </AccordionGroup>

          <Stack direction="row" spacing={2} justifyContent="flex-end" className="project-api-keys-modal-actions">
            <Button variant="outlined" onClick={onClose} className="project-api-keys-cancel-button">
              Cancel
            </Button>
            <Button
              onClick={handleSubmit}
              loading={createMutation.isPending}
              disabled={!canSubmit}
              data-testid="api-key-create-btn"
              className="project-api-keys-create-button"
            >
              Create API Key
            </Button>
          </Stack>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}

interface OneTimeSecretFieldProps {
  label: string;
  value: string;
  idPrefix: string;
}

/**
 * Labeled masked-value field shared by every "shown only once" secret display
 * (API key, callback signing secret): show/hide toggle plus copy button.
 */
function OneTimeSecretField({ label, value, idPrefix }: OneTimeSecretFieldProps) {
  const { copied, handleCopyToClipboard } = useCopyToClipboard();
  const [show, setShow] = useState(false);

  return (
    <FormControl sx={{ mb: 2 }} className={`${idPrefix}-form`}>
      <FormLabel className={`${idPrefix}-label`}>{label}</FormLabel>
      <Box sx={{ display: 'flex', gap: 1 }} className={`${idPrefix}-input-group`}>
        <Input
          value={show ? value : '\u2022'.repeat(value.length)}
          readOnly
          sx={{ flex: 1, fontFamily: 'monospace' }}
          className={`${idPrefix}-input`}
        />
        <IconButton
          aria-label={`${show ? 'Hide' : 'Show'} ${label}`}
          variant="outlined"
          onClick={() => setShow(!show)}
          size="sm"
          className={`${idPrefix}-visibility-button`}
          data-testid={`${idPrefix}-visibility-btn`}
        >
          {show ? <VisibilityOffIcon /> : <VisibilityIcon />}
        </IconButton>
        <Button
          startDecorator={<CopyIcon />}
          onClick={() => handleCopyToClipboard(value)}
          variant="outlined"
          size="sm"
          className={`${idPrefix}-copy-button`}
        >
          {copied ? 'Copied!' : 'Copy'}
        </Button>
      </Box>
    </FormControl>
  );
}

// Contract-backed reads in preference order. The created-key dialog tests the key against the
// first one its scopes open, so the snippet works for any key instead of 403ing a read-only one.
const KEY_TEST_CONTRACTS = [
  getMeContract,
  getCreditBalanceContract,
  listModelsContract,
  listFilesContract,
  listProjectsContract,
  listAgentsContract,
  listDataLakesContract,
  listFunctionsContract,
];

/** The GET path a key with `scopes` can call to prove it works, or undefined when none of them fits. */
export const keyTestPath = (scopes: readonly ApiKeyScopeValue[]): string | undefined =>
  KEY_TEST_CONTRACTS.find(contract => contract.scopes?.some(scope => scopes.includes(scope)))?.path;

interface KeyCreatedModalProps {
  open: boolean;
  onClose: () => void;
  apiKey: string;
  /** Present only for a fresh create response; absent for a rotated key or a pre-feature key. */
  callbackSigningSecret?: string;
  /** The key's scopes, which pick the endpoint the test snippet calls. */
  scopes: readonly ApiKeyScopeValue[];
  /** An MCP key: adds the command that connects Claude Code to the hosted /mcp endpoint. */
  explicitScopeOnly: boolean;
}

function SnippetBlock({ title, code, testId, hint }: { title: string; code: string; testId: string; hint?: string }) {
  const theme = useTheme();
  const isDarkMode = theme.palette.mode === 'dark';
  return (
    <Alert
      color="primary"
      startDecorator={<InfoOutlinedIcon />}
      sx={{ mb: 2 }}
      className="project-api-keys-created-info"
    >
      <Stack spacing={1}>
        <Typography level="body-sm">
          <strong>{title}</strong>
        </Typography>
        <Box
          component="pre"
          sx={{
            p: 1,
            bgcolor: isDarkMode ? 'neutral.900' : 'neutral.100',
            borderRadius: 'sm',
            fontSize: 'xs',
            overflow: 'auto',
            fontFamily: 'monospace',
          }}
          className="project-api-keys-documentation-code"
          data-testid={testId}
        >
          {code}
        </Box>
        {hint && (
          <Typography level="body-xs" data-testid={`${testId}-hint`}>
            {hint}
          </Typography>
        )}
      </Stack>
    </Alert>
  );
}

function KeyCreatedModal({
  open,
  onClose,
  apiKey,
  callbackSigningSecret,
  scopes,
  explicitScopeOnly,
}: KeyCreatedModalProps) {
  // The key stays in its one-time copy field only; the snippet reads it from the shell.
  const testPath = keyTestPath(scopes);
  const exampleCode =
    testPath &&
    `export B4M_API_KEY="<paste your API key>"
curl -H "Authorization: Bearer $B4M_API_KEY" \\
  ${window.location.origin}${testPath}`;

  return (
    <Modal open={open} onClose={onClose} className="project-api-keys-created-modal">
      <ModalDialog
        size="lg"
        className="project-api-keys-created-dialog"
        data-testid="api-key-created-dialog"
        // Joy caps the dialog height; scroll so the actions stay reachable on short windows
        sx={{ overflowY: 'auto' }}
      >
        <Typography level="h4" mb={2} color="success" className="project-api-keys-created-title">
          🎉 API Key Created Successfully!
        </Typography>

        <Alert
          color="warning"
          startDecorator={<WarningIcon />}
          sx={{ mb: 2 }}
          className="project-api-keys-created-warning"
        >
          <Typography level="body-sm">
            <strong>Important:</strong> This is the only time you&apos;ll see this key. Copy it now and store it
            securely.
          </Typography>
        </Alert>

        <OneTimeSecretField label="Your API Key" value={apiKey} idPrefix="project-api-keys-created" />

        {callbackSigningSecret && (
          <>
            <OneTimeSecretField
              label="Callback Signing Secret"
              value={callbackSigningSecret}
              idPrefix="project-api-keys-created-signing-secret"
            />
            <Typography
              level="body-xs"
              color="neutral"
              sx={{ mb: 2 }}
              className="project-api-keys-created-signing-secret-note"
            >
              Signs generation completion callbacks (the <code>X-Webhook-Signature-256</code> header) - also shown only
              once.
            </Typography>
          </>
        )}

        {exampleCode && <SnippetBlock title="Test your API key:" code={exampleCode} testId="api-key-created-snippet" />}

        {explicitScopeOnly && (
          <SnippetBlock
            title="Connect Claude Code:"
            code={buildHostedMcpClaudeCodeSnippet(window.location.origin)}
            testId="api-key-created-mcp-snippet"
            hint={HOSTED_MCP_CLAUDE_CODE_HINT}
          />
        )}

        <Stack direction="row" spacing={1} justifyContent="flex-end" className="project-api-keys-created-actions">
          <Button variant="outlined" onClick={onClose} className="project-api-keys-created-cancel-button">
            I&apos;ve Copied My Key
          </Button>
          <Button
            onClick={onClose}
            className="project-api-keys-created-continue-button"
            data-testid="api-key-created-continue-btn"
          >
            Continue
          </Button>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}

interface SigningSecretRevealModalProps {
  open: boolean;
  onClose: () => void;
  keyName: string;
  secret: string;
}

/** One-time reveal for a minted or rotated callback signing secret, same style as KeyCreatedModal. */
function SigningSecretRevealModal({ open, onClose, keyName, secret }: SigningSecretRevealModalProps) {
  return (
    <Modal open={open} onClose={onClose} className="project-api-keys-signing-secret-modal">
      <ModalDialog
        size="lg"
        className="project-api-keys-signing-secret-dialog"
        data-testid="api-key-signing-secret-dialog"
        sx={{ overflowY: 'auto' }}
      >
        <Typography level="h4" mb={2} color="success" className="project-api-keys-signing-secret-title">
          Signing secret ready for {keyName}
        </Typography>

        <Alert
          color="warning"
          startDecorator={<WarningIcon />}
          sx={{ mb: 2 }}
          className="project-api-keys-signing-secret-warning"
        >
          <Typography level="body-sm">
            <strong>Important:</strong> This is the only time you&apos;ll see this secret. Copy it now and store it
            securely.
          </Typography>
        </Alert>

        <OneTimeSecretField label="Callback Signing Secret" value={secret} idPrefix="project-api-keys-signing-secret" />

        <Typography level="body-xs" color="neutral" sx={{ mb: 2 }} className="project-api-keys-signing-secret-note">
          Signs generation completion callbacks (the <code>X-Webhook-Signature-256</code> header) for this key.
        </Typography>

        <Stack
          direction="row"
          spacing={1}
          justifyContent="flex-end"
          className="project-api-keys-signing-secret-actions"
        >
          <Button onClick={onClose} data-testid="api-key-signing-secret-done-btn">
            Done
          </Button>
        </Stack>
      </ModalDialog>
    </Modal>
  );
}

interface ApiDocumentationProps {
  sampleApiKey?: string;
}

function ApiDocumentation({ sampleApiKey = 'b4m_live_your_api_key_here' }: ApiDocumentationProps) {
  const { handleCopyToClipboard } = useCopyToClipboard();
  const [activeTab, setActiveTab] = useState(0);
  const origin = window.location.origin;

  const codeExamples = {
    curl: {
      listSessions: `curl -X GET \\
  -H "Authorization: Bearer ${sampleApiKey}" \\
  -H "Content-Type: application/json" \\
  ${origin}/api/sessions`,
      createSession: `curl -X POST \\
  -H "Authorization: Bearer ${sampleApiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{"name": "My API Session"}' \\
  ${origin}/api/v1/sessions`,
      aiChatSimple: `# Create a session first: POST ${origin}/api/v1/sessions with {"name": "My session"}
curl -N -X POST \\
  -H "Authorization: Bearer ${sampleApiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "session_id": "<session-id>",
    "message": "Hello! Can you help me with my project?",
    "model": "gpt-4o-mini",
    "temperature": 0.7,
    "max_tokens": 500
  }' \\
  ${origin}/api/v1/turns`,
      aiChatSync: `curl -X POST \\
  -H "Authorization: Bearer ${sampleApiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "message": "What is the capital of France?",
    "model": "gpt-4o-mini",
    "wait": true
  }' \\
  ${origin}/api/chat`,
      questStatus: `curl -X GET \\
  -H "Authorization: Bearer ${sampleApiKey}" \\
  ${origin}/api/v1/quests/quest_123`,
      aiChat: `curl -X POST \\
  -H "Authorization: Bearer ${sampleApiKey}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "sessionId": "your_session_id_here",
    "message": "Hello! Can you help me with my project?",
    "params": {
      "model": "gpt-4o-mini",
      "temperature": 0.7,
      "max_tokens": 500,
      "stream": false
    },
    "historyCount": 10,
    "fabFileIds": [],
    "messageFileIds": [],
    "promptMeta": {
      "session": {
        "id": "your_session_id_here",
        "name": "Your Session Name"
      }
    }
  }' \\
  ${origin}/api/ai/llm`,
    },
    javascript: {
      listSessions: `const response = await fetch('${origin}/api/sessions', {
  method: 'GET',
  headers: {
    Authorization: 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
  }
});
const sessions = await response.json();`,
      createSession: `const response = await fetch('${origin}/api/v1/sessions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    name: 'My API Session'
  })
});
const newSession = await response.json();`,
      aiChatSimple: `const response = await fetch('${origin}/api/chat', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    message: 'Hello! How can you help me today?',
    model: 'gpt-4o-mini',
    temperature: 0.7,
    max_tokens: 1000
  })
});
const result = await response.json();
// A fresh notebook was created; pass this back as sessionId to continue it.
const sessionId = result.sessionId;`,
      aiChatSync: `const response = await fetch('${origin}/api/chat', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    message: 'What is the capital of France?',
    model: 'gpt-4o-mini',
    wait: true
  })
});
const result = await response.json();
// A fresh notebook was created; pass this back as sessionId to continue it.
const sessionId = result.sessionId;`,
      questStatus: `const response = await fetch('${origin}/api/v1/quests/quest_123', {
  method: 'GET',
  headers: {
    Authorization: 'Bearer ${sampleApiKey}'
  }
});
const quest = await response.json();`,
      aiChat: `const response = await fetch('${origin}/api/ai/llm', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
  },
  body: JSON.stringify({
    sessionId: 'your_session_id',
    message: 'Hello! How can you help me today?',
    params: {
      model: 'gpt-4o-mini',
      temperature: 0.7,
      max_tokens: 1000
    }
  })
});
const aiResponse = await response.json();`,
    },
    python: {
      listSessions: `import requests

headers = {
    'Authorization': 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
}

response = requests.get('${origin}/api/sessions', headers=headers)
sessions = response.json()`,
      createSession: `import requests

headers = {
    'Authorization': 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
}

data = {'name': 'My API Session'}
response = requests.post('${origin}/api/v1/sessions', 
                        headers=headers, json=data)
new_session = response.json()`,
      aiChatSimple: `import requests

headers = {
    'Authorization': 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
}

data = {
    'message': 'Hello! How can you help me today?',
    'model': 'gpt-4o-mini',
    'temperature': 0.7,
    'max_tokens': 1000
}

response = requests.post('${origin}/api/chat', headers=headers, json=data)
result = response.json()
# A fresh notebook was created; pass this back as sessionId to continue it.
session_id = result['sessionId']`,
      aiChatSync: `import requests

headers = {
    'Authorization': 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
}

data = {
    'message': 'What is the capital of France?',
    'model': 'gpt-4o-mini',
    'wait': True
}

response = requests.post('${origin}/api/chat', headers=headers, json=data)
result = response.json()
# A fresh notebook was created; pass this back as sessionId to continue it.
session_id = result['sessionId']`,
      questStatus: `import requests

headers = {
    'Authorization': 'Bearer ${sampleApiKey}'
}

response = requests.get('${origin}/api/v1/quests/quest_123', headers=headers)
quest = response.json()`,
      aiChat: `import requests

headers = {
    'Authorization': 'Bearer ${sampleApiKey}',
    'Content-Type': 'application/json'
}

data = {
    'sessionId': 'your_session_id',
    'message': 'Hello! How can you help me today?',
    'params': {
        'model': 'gpt-4o-mini',
        'temperature': 0.7,
        'max_tokens': 1000
    }
}

response = requests.post('${origin}/api/ai/llm', headers=headers, json=data)
ai_response = response.json()`,
    },
  };

  // Docs tab shows only generic-flow scopes; dedicated-flow scopes (embed:chat) are
  // hidden until their mint flow ships (epic #41 Phase E) so we don't advertise a
  // scope/endpoint a user cannot use yet. Premium scopes need Opti access.
  const scopeDescriptions = useGenericApiKeyScopes();

  const copyCode = (code: string) => {
    handleCopyToClipboard(code);
  };

  return (
    <Box className="project-api-keys-documentation-container">
      <Typography level="body-sm" sx={{ color: 'text.secondary', mb: 2 }}>
        These guides cover the essentials. For every endpoint with full request and response schemas, see the{' '}
        <Link
          href={ExternalLinks.apiDocs}
          target="_blank"
          rel="noopener noreferrer"
          endDecorator={<OpenInNewIcon sx={{ fontSize: '14px' }} />}
          data-testid="api-keys-docs-reference-link"
        >
          API reference
        </Link>
        .
      </Typography>
      <Tabs
        value={activeTab}
        onChange={(_, value) => setActiveTab(value as number)}
        className="project-api-keys-documentation-tabs"
      >
        <TabList sx={{ gap: 1, mb: '20px', flexWrap: 'wrap' }}>
          <StyledTab>Quick Start</StyledTab>
          <StyledTab>Endpoints</StyledTab>
          <StyledTab data-testid="api-keys-docs-scopes-tab">Scopes</StyledTab>
          <StyledTab>Examples</StyledTab>
        </TabList>

        <TabPanel value={0} className="project-api-keys-documentation-tabpanel">
          <Stack spacing={3}>
            <Alert
              color="primary"
              variant="soft"
              sx={theme => ({
                backgroundColor: theme.palette.mode === 'light' ? '#F7F9FB' : undefined, // gray[25]
                alignSelf: 'flex-start',
                width: 'fit-content',
                p: 2,
              })}
            >
              <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: '16px' }}>
                <InfoOutlinedIcon sx={{ fontSize: '20px', color: 'text.primary', mt: 0.5, opacity: 0.5 }} />
                <Typography level="body-sm" sx={{ color: 'text.primary' }}>
                  Use your API key to authenticate requests by sending it as{' '}
                  <code>Authorization: Bearer &lt;key&gt;</code>. The <code>/api/v1/turns</code> endpoint streams the
                  reply as Server-Sent Events. The older <code>/api/chat</code> endpoint is deprecated (sunset
                  2027-06-30) and supports both asynchronous (returns quest ID for tracking) and synchronous modes (add{' '}
                  <code>&quot;wait&quot;: true</code> to get the response immediately). Pass <code>sessionId</code> to
                  continue an existing notebook. An API key that omits it starts a new notebook (named{' '}
                  <code>API chat - ...</code>) and returns its id as <code>sessionId</code> - pass that back to continue
                  the conversation. Add <code>&quot;newConversation&quot;: true</code> to force a new notebook.
                  (First-party browser requests still fall back to your most recent notebook.)
                </Typography>
              </Box>
            </Alert>

            <Card
              className="project-api-keys-documentation-card"
              sx={theme => ({
                backgroundColor: 'primary.softBg',
                border: '1px solid',
                borderColor: hairlineBorderColor(theme),
                borderRadius: '8px',
              })}
            >
              <CardContent className="project-api-keys-documentation-card-content">
                <Typography level="title-md" sx={{ mb: 2 }} className="project-api-keys-documentation-card-title">
                  1. Test Your Connection
                </Typography>
                <Box sx={{ position: 'relative' }} className="project-api-keys-documentation-code-container">
                  <Box
                    component="pre"
                    sx={{
                      p: 2,
                      bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                      color: 'text.primary',
                      borderRadius: 'sm',
                      fontSize: 'sm',
                      overflow: 'auto',
                      fontFamily: 'monospace',
                      marginBlock: 0,
                    }}
                    className="project-api-keys-documentation-code"
                  >
                    {codeExamples.curl.listSessions}
                  </Box>
                  <IconButton
                    aria-label="Copy curl list sessions example"
                    size="sm"
                    variant="outlined"
                    sx={{ position: 'absolute', top: 8, right: 8 }}
                    onClick={() => copyCode(codeExamples.curl.listSessions)}
                    className="project-api-keys-documentation-copy-button"
                  >
                    <CopyIcon />
                  </IconButton>
                </Box>
              </CardContent>
            </Card>

            <Card
              sx={theme => ({
                backgroundColor: 'primary.softBg',
                border: '1px solid',
                borderColor: hairlineBorderColor(theme),
                borderRadius: '8px',
              })}
            >
              <CardContent>
                <Typography level="title-md" sx={{ mb: 2 }}>
                  2. Create a Notebook
                </Typography>
                <Box sx={{ position: 'relative' }} className="project-api-keys-documentation-example-code-container">
                  <Box
                    component="pre"
                    sx={{
                      p: 2,
                      bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                      color: 'text.primary',
                      borderRadius: 'sm',
                      fontSize: 'sm',
                      overflow: 'auto',
                      fontFamily: 'monospace',
                      marginBlock: 0,
                    }}
                  >
                    {codeExamples.curl.createSession}
                  </Box>
                  <IconButton
                    aria-label="Copy curl create session example"
                    size="sm"
                    variant="outlined"
                    sx={{ position: 'absolute', top: 8, right: 8 }}
                    onClick={() => copyCode(codeExamples.curl.createSession)}
                  >
                    <CopyIcon />
                  </IconButton>
                </Box>
              </CardContent>
            </Card>

            <Card
              sx={theme => ({
                backgroundColor: 'primary.softBg',
                border: '1px solid',
                borderColor: hairlineBorderColor(theme),
                borderRadius: '8px',
              })}
            >
              <CardContent>
                <Typography level="title-md" sx={{ mb: 2 }}>
                  3. Chat with AI
                </Typography>
                <Box sx={{ position: 'relative' }}>
                  <Box
                    component="pre"
                    sx={{
                      p: 2,
                      bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                      color: 'text.primary',
                      borderRadius: 'sm',
                      fontSize: 'sm',
                      overflow: 'auto',
                      fontFamily: 'monospace',
                      marginBlock: 0,
                    }}
                  >
                    {codeExamples.curl.aiChatSimple}
                  </Box>
                  <IconButton
                    aria-label="Copy curl ai chat simple example"
                    size="sm"
                    variant="outlined"
                    sx={{ position: 'absolute', top: 8, right: 8 }}
                    onClick={() => copyCode(codeExamples.curl.aiChatSimple)}
                  >
                    <CopyIcon />
                  </IconButton>

                  <Typography
                    level="body-xs"
                    sx={{
                      mt: '16px',
                      fontStyle: 'italic',
                      color: theme => alpha(theme.palette.text.primary, 0.5),
                    }}
                  >
                    <strong>Tip:</strong> Add <code>&quot;sessionId&quot;: &quot;your_session_id&quot;</code> to chat
                    with a specific notebook instead of your most recent one.
                  </Typography>
                </Box>
              </CardContent>
            </Card>
          </Stack>
        </TabPanel>

        <TabPanel value={1} className="project-api-keys-documentation-tabpanel">
          <Stack spacing={2} className="project-api-keys-documentation-stack">
            <Box sx={{ overflowX: 'auto' }}>
              <Table
                className="project-api-keys-documentation-table"
                sx={{
                  minWidth: 680,
                  tableLayout: 'auto',
                  '& thead th': { ...tableHeaderSx, whiteSpace: 'nowrap' },
                  '& td:nth-of-type(2)': { whiteSpace: 'nowrap' },
                }}
              >
                <thead>
                  <tr>
                    <th>Method</th>
                    <th>Endpoint</th>
                    <th>Description</th>
                    <th>Required Scopes</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <Chip size="sm" color="primary">
                        GET
                      </Chip>
                    </td>
                    <td>
                      <code>/api/sessions</code>
                    </td>
                    <td>List your notebooks</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        notebooks:read
                      </Chip>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <Chip size="sm" color="success">
                        POST
                      </Chip>
                    </td>
                    <td>
                      <code>/api/v1/sessions</code>
                    </td>
                    <td>Create a new notebook</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        notebooks:write
                      </Chip>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <Chip size="sm" color="success">
                        POST
                      </Chip>
                    </td>
                    <td>
                      <code>/api/chat</code>
                    </td>
                    <td>Send AI chat message (simplified)</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        ai:chat
                      </Chip>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <Chip size="sm" color="primary">
                        GET
                      </Chip>
                    </td>
                    <td>
                      <code>/api/v1/quests/:id</code>
                    </td>
                    <td>Check quest status and retrieve results</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        ai:chat
                      </Chip>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <Chip size="sm" color="success">
                        POST
                      </Chip>
                    </td>
                    <td>
                      <code>/api/ai/llm</code>
                    </td>
                    <td>Send AI chat message (advanced)</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        ai:chat
                      </Chip>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <Chip size="sm" color="primary">
                        GET
                      </Chip>
                    </td>
                    <td>
                      <code>/api/files</code>
                    </td>
                    <td>List your files</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        files:read
                      </Chip>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <Chip size="sm" color="success">
                        POST
                      </Chip>
                    </td>
                    <td>
                      <code>/api/files</code>
                    </td>
                    <td>Upload a file</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        files:write
                      </Chip>
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <Chip size="sm" color="primary">
                        GET
                      </Chip>
                    </td>
                    <td>
                      <code>/api/projects</code>
                    </td>
                    <td>List your projects</td>
                    <td>
                      <Chip size="sm" variant="soft">
                        projects:read
                      </Chip>
                    </td>
                  </tr>
                </tbody>
              </Table>
            </Box>
          </Stack>
        </TabPanel>

        <TabPanel value={2} className="project-api-keys-documentation-tabpanel">
          <Stack spacing={2} className="project-api-keys-documentation-stack">
            <Typography level="body-sm" sx={{ mt: 0, color: 'text.primary' }}>
              Each API key can have different permissions (scopes). Make sure your key has the right scopes for the
              endpoints you want to access.
            </Typography>

            <Stack spacing={2} className="project-api-keys-documentation-scope-list">
              {scopeDescriptions.map(item => (
                <Card
                  key={item.value}
                  variant="outlined"
                  className="project-api-keys-documentation-scope-card"
                  sx={theme => ({
                    backgroundColor: 'primary.softBg',
                    border: '1px solid',
                    borderColor: hairlineBorderColor(theme),
                    borderRadius: '8px',
                  })}
                >
                  <CardContent>
                    <Stack direction="row" alignItems="center" spacing={0} sx={{ mb: 1, gap: '16px' }}>
                      <Chip variant="soft" color="primary" sx={{ p: 0, color: 'text.primary', fontSize: '16px' }}>
                        {item.value}
                      </Chip>
                      <Typography
                        level="body-md"
                        sx={{
                          p: 0,
                          ml: 0,
                          fontSize: '14px',
                          color: theme => alpha(theme.palette.text.primary, 0.5),
                        }}
                      >
                        {item.description}
                      </Typography>
                    </Stack>
                    <ScopeEndpointList scope={item.value} endpoints={item.endpoints} />
                  </CardContent>
                </Card>
              ))}
            </Stack>
          </Stack>
        </TabPanel>

        <TabPanel value={3} className="project-api-keys-documentation-tabpanel">
          <Stack spacing={3} className="project-api-keys-documentation-stack">
            <Tabs defaultValue={0} className="project-api-keys-documentation-example-tabs">
              <TabList className="project-api-keys-documentation-example-tablist" sx={{ gap: '2px', mb: '20px' }}>
                <StyledTab className="project-api-keys-documentation-example-tab">cURL</StyledTab>
                <StyledTab className="project-api-keys-documentation-example-tab">JavaScript</StyledTab>
                <StyledTab className="project-api-keys-documentation-example-tab">Python</StyledTab>
              </TabList>

              <TabPanel value={0} className="project-api-keys-documentation-example-tabpanel">
                <Stack spacing={2}>
                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        List Sessions
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                            marginBlock: 0,
                          }}
                        >
                          {codeExamples.curl.listSessions}
                        </Box>
                        <IconButton
                          aria-label="Copy curl list sessions example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.curl.listSessions)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Chat with AI (Simplified)
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                            marginBlock: 0,
                          }}
                        >
                          {codeExamples.curl.aiChatSimple}
                        </Box>
                        <IconButton
                          aria-label="Copy curl ai chat simple example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.curl.aiChatSimple)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>

                      <Typography
                        level="body-xs"
                        sx={{
                          mt: '16px',
                          fontStyle: 'italic',
                          color: theme => alpha(theme.palette.text.primary, 0.5),
                        }}
                      >
                        <strong>Tip:</strong> Add <code>&quot;sessionId&quot;: &quot;your_session_id&quot;</code> to
                        chat with a specific notebook instead of your most recent one.
                      </Typography>

                      <Typography
                        level="body-xs"
                        sx={{
                          mt: '8px',
                          fontStyle: 'italic',
                          color: theme => alpha(theme.palette.text.primary, 0.5),
                        }}
                      >
                        <strong>Response:</strong>{' '}
                        <code>{`{"id": "quest_123", "status": "queued", "message_received": true}`}</code>
                      </Typography>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Chat with AI (Synchronous)
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                            marginBlock: 0,
                          }}
                        >
                          {codeExamples.curl.aiChatSync}
                        </Box>
                        <IconButton
                          aria-label="Copy curl ai chat sync example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.curl.aiChatSync)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>

                      <Typography
                        level="body-xs"
                        sx={{
                          mt: '16px',
                          fontStyle: 'italic',
                          color: theme => alpha(theme.palette.text.primary, 0.5),
                        }}
                      >
                        <strong>Synchronous Mode:</strong> Add <code>&quot;wait&quot;: true</code> to wait for the AI
                        response before the API returns.
                      </Typography>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Check Quest Status
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                            marginBlock: 0,
                          }}
                        >
                          {codeExamples.curl.questStatus}
                        </Box>
                        <IconButton
                          aria-label="Copy curl quest status example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.curl.questStatus)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>

                      <Typography
                        level="body-xs"
                        sx={{
                          mt: '16px',
                          fontStyle: 'italic',
                          color: theme => alpha(theme.palette.text.primary, 0.5),
                        }}
                      >
                        <strong>Quest Tracking:</strong> Use the quest ID from async requests to check status and
                        retrieve results.
                      </Typography>
                    </CardContent>
                  </Card>
                </Stack>
              </TabPanel>

              <TabPanel value={1}>
                <Stack spacing={2}>
                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        List Sessions
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.javascript.listSessions}
                        </Box>
                        <IconButton
                          aria-label="Copy javascript list sessions example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.javascript.listSessions)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Chat with AI (Simplified)
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.javascript.aiChatSimple}
                        </Box>
                        <IconButton
                          aria-label="Copy javascript ai chat simple example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.javascript.aiChatSimple)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Chat with AI (Synchronous)
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.javascript.aiChatSync}
                        </Box>
                        <IconButton
                          aria-label="Copy javascript ai chat sync example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.javascript.aiChatSync)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Check Quest Status
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.javascript.questStatus}
                        </Box>
                        <IconButton
                          aria-label="Copy javascript quest status example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.javascript.questStatus)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>
                </Stack>
              </TabPanel>

              <TabPanel value={2}>
                <Stack spacing={2}>
                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        List Sessions
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.python.listSessions}
                        </Box>
                        <IconButton
                          aria-label="Copy python list sessions example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.python.listSessions)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Chat with AI (Simplified)
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.python.aiChatSimple}
                        </Box>
                        <IconButton
                          aria-label="Copy python ai chat simple example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.python.aiChatSimple)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Chat with AI (Synchronous)
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.python.aiChatSync}
                        </Box>
                        <IconButton
                          aria-label="Copy python ai chat sync example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.python.aiChatSync)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>

                  <Card
                    sx={theme => ({
                      backgroundColor: 'primary.softBg',
                      border: '1px solid',
                      borderColor: hairlineBorderColor(theme),
                      borderRadius: '8px',
                    })}
                  >
                    <CardContent>
                      <Typography level="title-md" sx={{ mb: 2 }}>
                        Check Quest Status
                      </Typography>
                      <Box sx={{ position: 'relative' }}>
                        <Box
                          component="pre"
                          sx={{
                            p: 2,
                            bgcolor: theme => (theme.palette.mode === 'dark' ? '#0E1214' : '#F4F7F9'),
                            color: 'text.primary',
                            marginBlock: 0,
                            borderRadius: 'sm',
                            fontSize: 'sm',
                            overflow: 'auto',
                            fontFamily: 'monospace',
                          }}
                        >
                          {codeExamples.python.questStatus}
                        </Box>
                        <IconButton
                          aria-label="Copy python quest status example"
                          size="sm"
                          variant="outlined"
                          sx={{ position: 'absolute', top: 8, right: 8 }}
                          onClick={() => copyCode(codeExamples.python.questStatus)}
                        >
                          <CopyIcon />
                        </IconButton>
                      </Box>
                    </CardContent>
                  </Card>
                </Stack>
              </TabPanel>
            </Tabs>
          </Stack>
        </TabPanel>
      </Tabs>
    </Box>
  );
}

export default function UserApiKeysTab() {
  const { data, isLoading, error, refetch } = useGetUserApiKeys();
  const { data: billingOrgs } = useBillingOrganizations();
  const orgNameById = new Map((billingOrgs ?? []).map(org => [org.id, org.name]));
  const { data: eligibility } = useApiKeyEligibility();
  const createBlockedByGate =
    eligibility?.canCreate === false &&
    !(billingOrgs ?? []).some(org => !(eligibility.refusedOrgIds ?? []).includes(org.id));
  const [showNewKeyModal, setShowNewKeyModal] = useState(false);
  const [showKeyCreatedModal, setShowKeyCreatedModal] = useState(false);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState('');
  const [newlyCreatedSigningSecret, setNewlyCreatedSigningSecret] = useState<string | undefined>(undefined);
  const [newlyCreatedScopes, setNewlyCreatedScopes] = useState<ApiKeyScopeValue[]>([]);
  const [newlyCreatedExplicitScopeOnly, setNewlyCreatedExplicitScopeOnly] = useState(false);
  const [mainTab, setMainTab] = useState(0);
  // Off by default: revoked rows accumulate forever (scopes are write-once, so
  // every scope change mints a replacement and leaves one behind) and their
  // audit value is served by the toggle, not by permanent screen space.
  const [showRevoked, setShowRevoked] = useState(false);
  const [keyPendingDelete, setKeyPendingDelete] = useState<IUserApiKeyDocument | null>(null);
  const [keyPendingRevoke, setKeyPendingRevoke] = useState<IUserApiKeyDocument | null>(null);
  const [keyEditingSpendCap, setKeyEditingSpendCap] = useState<IUserApiKeyDocument | null>(null);
  const spendCapMutation = useSetApiKeyMonthlySpendCap({
    onSuccess: () => {
      toast.success('Spend cap saved');
      setKeyEditingSpendCap(null);
    },
  });
  const [signingSecretRotationPending, setSigningSecretRotationPending] = useState<IUserApiKeyDocument | null>(null);
  const [revealedSigningSecret, setRevealedSigningSecret] = useState<{ keyName: string; secret: string } | null>(null);

  const rotateMutation = useRotateUserApiKey({
    onSuccess: result => {
      setNewlyCreatedKey(result.key);
      setNewlyCreatedSigningSecret(undefined);
      // Rotation keeps the key's scopes and MCP flag; the response omits them, so read them off the list.
      const rotated = data?.find(key => key.id === result.id);
      setNewlyCreatedScopes(rotated?.scopes ?? []);
      setNewlyCreatedExplicitScopeOnly(rotated?.explicitScopeOnly === true);
      setShowKeyCreatedModal(true);
    },
  });

  // With revoked rows hidden, revoking makes the row leave the list - so say so,
  // rather than leaving a silent disappearance as the only feedback.
  const revokeMutation = useRevokeUserApiKey({
    onSuccess: () => {
      toast.success('API key revoked');
      setKeyPendingRevoke(null);
    },
  });

  const deleteMutation = useDeleteUserApiKey({
    onSuccess: () => {
      toast.success('API key deleted');
      setKeyPendingDelete(null);
    },
  });

  const signingSecretMutation = useRotateCallbackSigningSecret({
    onSuccess: result => {
      setSigningSecretRotationPending(null);
      setRevealedSigningSecret({ keyName: result.name, secret: result.callbackSigningSecret });
    },
  });

  const handleNewKeySuccess = (result: CreateUserApiKeyResponse) => {
    setNewlyCreatedKey(result.key);
    setNewlyCreatedSigningSecret(result.callbackSigningSecret);
    setNewlyCreatedScopes(result.scopes ?? []);
    setNewlyCreatedExplicitScopeOnly(result.explicitScopeOnly === true);
    setShowKeyCreatedModal(true);
  };

  // Creating a secret for the first time has nothing to break, so it mints immediately;
  // replacing one invalidates callbacks already signed with the old secret, so that goes
  // through the confirmation modal below.
  const handleSigningSecretAction = (key: IUserApiKeyDocument) => {
    if (key.callbackSigningSecretCreatedAt) {
      setSigningSecretRotationPending(key);
    } else {
      signingSecretMutation.mutate(key.id);
    }
  };

  const getStatusColor = (key: IUserApiKeyDocument) => {
    if (isRevoked(key)) return 'danger';
    if (key.expiresAt && dayjs(key.expiresAt).isBefore(dayjs())) return 'warning';
    return 'success';
  };

  const getStatusText = (key: IUserApiKeyDocument) => {
    if (isRevoked(key)) return 'Revoked';
    if (key.expiresAt && dayjs(key.expiresAt).isBefore(dayjs())) return 'Expired';
    return 'Active';
  };

  // The server decides legacy status. The badge waits for an end date: while none is announced
  // every older key is legacy, and a dateless badge on all of them would only alarm.
  const legacyEndsAt = (key: IUserApiKeyListItem) => (key.legacy ? key.legacyEndsAt : null);

  const keys = data ?? [];
  const revokedCount = keys.filter(isRevoked).length;
  const legacyKeyEndDates = keys.map(legacyEndsAt).filter(endsAt => endsAt !== null);
  const visibleKeys = showRevoked ? keys : keys.filter(key => !isRevoked(key));

  return (
    <Box
      sx={theme => ({
        ...cardSurfaceSx(theme),
        display: 'flex',
        flexDirection: 'column',
        gap: '20px',
        padding: '1.25rem',
        height: '100%',
        overflow: 'auto',
      })}
    >
      <Tabs value={mainTab} onChange={(_, value) => setMainTab(value as number)}>
        <TabList sx={{ gap: '2px', mb: '20px', flexWrap: 'wrap' }}>
          <StyledTab>My keys</StyledTab>
          <StyledTab data-testid="api-keys-docs-tab">API Documentation</StyledTab>
        </TabList>

        <TabPanel value={0}>
          <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1.5} mb={2}>
            <Typography level="title-md" sx={{ color: 'text.primary' }}>
              Manage Your API Keys
            </Typography>
            <Box display="flex" gap={1} flexWrap="wrap" alignItems="center">
              {revokedCount > 0 && (
                <Checkbox
                  size="sm"
                  label={`Show revoked (${revokedCount})`}
                  checked={showRevoked}
                  onChange={event => setShowRevoked(event.target.checked)}
                  slotProps={{ input: { 'data-testid': 'api-keys-show-revoked' } }}
                  sx={{ mr: 1, whiteSpace: 'nowrap' }}
                />
              )}
              <Button
                component="a"
                href={ExternalLinks.apiDocs}
                target="_blank"
                rel="noopener noreferrer"
                variant="outlined"
                color="neutral"
                endDecorator={<OpenInNewIcon sx={{ fontSize: '16px' }} />}
                data-testid="api-keys-open-docs-btn"
              >
                API Docs
              </Button>
              <Tooltip title="Refresh">
                <IconButton aria-label="Refresh" onClick={() => refetch()} variant="outlined">
                  <RefreshIcon />
                </IconButton>
              </Tooltip>
              <Button
                startDecorator={<AddIcon />}
                onClick={() => setShowNewKeyModal(true)}
                variant="solid"
                disabled={createBlockedByGate}
                data-testid="api-keys-create-btn"
              >
                Create API Key
              </Button>
            </Box>
          </Box>

          {createBlockedByGate && (
            <Alert color="warning" variant="soft" sx={{ mb: 2 }} data-testid="api-keys-gate-notice">
              {eligibility?.message}
            </Alert>
          )}

          {legacyKeyEndDates.length > 0 && (
            <Alert color="warning" variant="soft" sx={{ mb: 2 }} data-testid="api-keys-legacy-alert">
              <Typography level="body-sm">
                {legacyKeyEndDates.length === 1
                  ? 'One key in this list uses'
                  : `${legacyKeyEndDates.length} keys in this list use`}{' '}
                legacy access, which ends on {dayjs(legacyKeyEndDates[0]).format('MMM D, YYYY')}. After that, endpoints
                that now require scopes refuse a key that does not hold them. Create a new key with the scopes your
                integration needs and switch to it; rotating a legacy key keeps it legacy.
              </Typography>
            </Alert>
          )}

          {isLoading ? (
            <Box display="flex" justifyContent="center" alignItems="center" minHeight="200px">
              <CircularProgress />
            </Box>
          ) : error ? (
            <Box p={2}>
              <Typography color="danger">Error loading API keys</Typography>
              <Button onClick={() => refetch()} variant="soft" sx={{ mt: 2 }}>
                Retry
              </Button>
            </Box>
          ) : keys.length === 0 ? (
            <Alert color="neutral" startDecorator={<InfoOutlinedIcon />}>
              <Typography>
                You don&apos;t have any API keys yet. Create one to get started with programmatic access to your
                account.
              </Typography>
            </Alert>
          ) : visibleKeys.length === 0 ? (
            <Alert color="neutral" startDecorator={<InfoOutlinedIcon />}>
              <Typography data-testid="api-keys-all-revoked">
                All of your API keys are revoked. Turn on Show revoked to see or delete them.
              </Typography>
            </Alert>
          ) : (
            <Box sx={{ overflowX: 'auto' }}>
              <Table
                stickyHeader
                hoverRow
                sx={{
                  minWidth: 860,
                  tableLayout: 'auto',
                  '& th, & td': { whiteSpace: 'nowrap' },
                  '& thead th': tableHeaderSx,
                }}
              >
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Billing</th>
                    <th>Key Prefix</th>
                    <th>Scopes</th>
                    <th>Status</th>
                    <th>Created</th>
                    <th>Last Used</th>
                    <th>Expires</th>
                    <th>Signing Secret</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleKeys.map(key => (
                    <tr key={key.id}>
                      <td>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <Typography fontWeight="lg">{key.name}</Typography>
                          {key.explicitScopeOnly && (
                            <Tooltip
                              title={`MCP key. Publish and share ceiling: ${key.exposureCeiling ?? 'private'}`}
                              variant="soft"
                              size="sm"
                            >
                              <Chip
                                size="sm"
                                variant="soft"
                                color="primary"
                                data-testid={`api-key-mcp-badge-${key.id}`}
                              >
                                MCP: {key.exposureCeiling ?? 'private'}
                              </Chip>
                            </Tooltip>
                          )}
                          {key.explicitScopeOnly && key.monthlySpendCap !== undefined && (
                            <Chip
                              size="sm"
                              variant="soft"
                              color="neutral"
                              data-testid={`api-key-spend-cap-badge-${key.id}`}
                            >
                              {formatMonthlySpend(monthSpentCredits(key), key.monthlySpendCap)}
                            </Chip>
                          )}
                          {legacyEndsAt(key) && (
                            <Tooltip
                              title="This key was created before scopes were enforced. Before this date, create a new key with the scopes it needs; rotating keeps the key legacy."
                              variant="soft"
                              size="sm"
                              sx={{ maxWidth: 320 }}
                            >
                              <Chip
                                size="sm"
                                variant="soft"
                                color="warning"
                                data-testid={`api-key-legacy-badge-${key.id}`}
                              >
                                Legacy until {dayjs(legacyEndsAt(key)).format('MMM D, YYYY')}
                              </Chip>
                            </Tooltip>
                          )}
                        </Box>
                      </td>
                      <td>
                        {key.organizationId ? (
                          <Tooltip
                            title={`Usage bills the ${orgNameById.get(key.organizationId) ?? 'organization'} credit pool`}
                            variant="soft"
                            size="sm"
                          >
                            <Chip size="sm" variant="soft" color="primary" data-testid="api-key-billing-badge">
                              {orgNameById.get(key.organizationId) ?? 'Organization'}
                            </Chip>
                          </Tooltip>
                        ) : (
                          <Chip size="sm" variant="soft" color="neutral" data-testid="api-key-billing-badge">
                            Personal
                          </Chip>
                        )}
                      </td>
                      <td>
                        <Typography fontFamily="monospace" fontSize="sm">
                          {key.keyPrefix}•••
                        </Typography>
                      </td>
                      <td>
                        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                          {key.scopes.slice(0, 2).map(scope => (
                            <Chip key={scope} size="sm" variant="soft">
                              {scope}
                            </Chip>
                          ))}
                          {key.scopes.length > 2 && (
                            <Chip size="sm" variant="soft" color="neutral">
                              +{key.scopes.length - 2}
                            </Chip>
                          )}
                        </Box>
                      </td>
                      <td>
                        <Tooltip title={revocationTooltip(key) ?? ''} data-testid={`api-key-status-${key.id}`}>
                          <Chip variant="soft" color={getStatusColor(key)}>
                            {getStatusText(key)}
                          </Chip>
                        </Tooltip>
                      </td>
                      <td>
                        <Typography level="body-xs">{dayjs(key.createdAt).format('MMM D, YYYY')}</Typography>
                      </td>
                      <td>
                        <Typography level="body-xs" color="neutral">
                          {key.lastUsedAt ? dayjs(key.lastUsedAt).fromNow() : 'Never'}
                        </Typography>
                      </td>
                      <td>
                        <Typography
                          level="body-xs"
                          color={key.expiresAt && dayjs(key.expiresAt).isBefore(dayjs()) ? 'danger' : 'neutral'}
                        >
                          {key.expiresAt ? dayjs(key.expiresAt).format('MMM D, YYYY') : 'Never'}
                        </Typography>
                      </td>
                      <td>
                        <Stack spacing={0.5} alignItems="flex-start">
                          <Typography
                            level="body-xs"
                            color="neutral"
                            data-testid={`api-key-signing-secret-status-${key.id}`}
                          >
                            {key.callbackSigningSecretCreatedAt
                              ? `Signing secret: created ${dayjs(key.callbackSigningSecretCreatedAt).format('MMM D, YYYY')}`
                              : 'No signing secret'}
                          </Typography>
                          {!isRevoked(key) && (
                            <Button
                              size="sm"
                              variant="outlined"
                              onClick={() => handleSigningSecretAction(key)}
                              loading={signingSecretMutation.isPending && signingSecretMutation.variables === key.id}
                              data-testid={`api-key-signing-secret-action-${key.id}`}
                            >
                              {key.callbackSigningSecretCreatedAt ? 'Rotate signing secret' : 'Create signing secret'}
                            </Button>
                          )}
                        </Stack>
                      </td>
                      <td>
                        <Box display="flex" gap={1}>
                          <Tooltip title="Rotate key">
                            <IconButton
                              aria-label="Rotate key"
                              size="sm"
                              variant="outlined"
                              onClick={() => rotateMutation.mutate(key.id)}
                              loading={rotateMutation.isPending}
                              disabled={isRevoked(key)}
                            >
                              <RotateLeftIcon />
                            </IconButton>
                          </Tooltip>
                          {key.explicitScopeOnly && (
                            <Tooltip title="Monthly spend cap">
                              <IconButton
                                size="sm"
                                variant="outlined"
                                onClick={() => setKeyEditingSpendCap(key)}
                                disabled={isRevoked(key)}
                                aria-label={`Monthly spend cap for ${key.name}`}
                                data-testid={`api-key-spend-cap-${key.id}`}
                              >
                                <SavingsOutlinedIcon />
                              </IconButton>
                            </Tooltip>
                          )}
                          <Tooltip title="Revoke key">
                            <IconButton
                              size="sm"
                              variant="outlined"
                              color="danger"
                              onClick={() => setKeyPendingRevoke(key)}
                              disabled={isRevoked(key)}
                              aria-label={`Revoke ${key.name}`}
                              data-testid={`api-key-revoke-${key.id}`}
                            >
                              <BlockIcon />
                            </IconButton>
                          </Tooltip>
                          {/* span wrapper: a disabled button emits no pointer events, and the
                              disabled-state tooltip is the one carrying the instruction. */}
                          {/* Must stay identical to the ConflictError in userApiKeyService/delete.ts,
                              which is what surfaces if this guard is ever bypassed. */}
                          <Tooltip
                            title={isRevoked(key) ? 'Delete permanently' : 'Revoke this API key before deleting it'}
                          >
                            <span>
                              <IconButton
                                size="sm"
                                variant="outlined"
                                color="danger"
                                onClick={() => setKeyPendingDelete(key)}
                                disabled={!isRevoked(key)}
                                aria-label={`Delete ${key.name}`}
                                data-testid={`api-key-delete-${key.id}`}
                              >
                                <DeleteOutlineIcon />
                              </IconButton>
                            </span>
                          </Tooltip>
                        </Box>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Box>
          )}
        </TabPanel>

        <TabPanel value={1}>
          <ApiDocumentation sampleApiKey={data?.[0]?.keyPrefix ? `${data[0].keyPrefix}...` : undefined} />
        </TabPanel>
      </Tabs>

      <NewKeyModal open={showNewKeyModal} onClose={() => setShowNewKeyModal(false)} onSuccess={handleNewKeySuccess} />

      <KeyCreatedModal
        open={showKeyCreatedModal}
        onClose={() => setShowKeyCreatedModal(false)}
        apiKey={newlyCreatedKey}
        callbackSigningSecret={newlyCreatedSigningSecret}
        scopes={newlyCreatedScopes}
        explicitScopeOnly={newlyCreatedExplicitScopeOnly}
      />

      <ConfirmationModal
        open={keyPendingRevoke !== null}
        onClose={() => setKeyPendingRevoke(null)}
        onConfirm={() => {
          if (keyPendingRevoke) revokeMutation.mutate({ keyId: keyPendingRevoke.id, reason: 'Revoked by user' });
        }}
        loading={revokeMutation.isPending}
        title="Revoke API key"
        description={`Revoke "${keyPendingRevoke?.name}"? Anything using it stops working immediately, and a revoked key cannot be restored.`}
        confirmText="Revoke"
        confirmColor="danger"
        showWarningIcon
      />

      <ConfirmationModal
        open={keyPendingDelete !== null}
        onClose={() => setKeyPendingDelete(null)}
        onConfirm={() => {
          if (keyPendingDelete) deleteMutation.mutate(keyPendingDelete.id);
        }}
        loading={deleteMutation.isPending}
        title="Delete API key"
        description={`Remove "${keyPendingDelete?.name}" from your list for good. It is already revoked, so nothing can authenticate with it either way - but usage recorded while it was active will no longer show its name.`}
        confirmText="Delete"
        confirmColor="danger"
        showWarningIcon
      />

      <ConfirmationModal
        open={signingSecretRotationPending !== null}
        onClose={() => setSigningSecretRotationPending(null)}
        onConfirm={() => {
          if (signingSecretRotationPending) signingSecretMutation.mutate(signingSecretRotationPending.id);
        }}
        loading={signingSecretMutation.isPending}
        title="Rotate signing secret"
        description={`Deliveries signed after rotation use the new secret for "${signingSecretRotationPending?.name}". Update the receiver with the new secret first, or it will start rejecting callbacks.`}
        confirmText="Rotate"
        confirmColor="danger"
        showWarningIcon
      />

      <MonthlySpendCapModal
        open={keyEditingSpendCap !== null}
        onClose={() => setKeyEditingSpendCap(null)}
        subjectName={keyEditingSpendCap?.name ?? ''}
        currentCap={keyEditingSpendCap?.monthlySpendCap ?? null}
        spentCredits={keyEditingSpendCap ? monthSpentCredits(keyEditingSpendCap) : 0}
        saving={spendCapMutation.isPending}
        onSave={monthlySpendCap => {
          if (keyEditingSpendCap) spendCapMutation.mutate({ keyId: keyEditingSpendCap.id, monthlySpendCap });
        }}
      />

      <SigningSecretRevealModal
        open={revealedSigningSecret !== null}
        onClose={() => setRevealedSigningSecret(null)}
        keyName={revealedSigningSecret?.keyName ?? ''}
        secret={revealedSigningSecret?.secret ?? ''}
      />
    </Box>
  );
}
