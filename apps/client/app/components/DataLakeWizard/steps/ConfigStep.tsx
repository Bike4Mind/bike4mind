import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Checkbox,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  LinearProgress,
  Radio,
  RadioGroup,
  Stack,
  Textarea,
  Typography,
} from '@mui/joy';
import { useTheme } from '@mui/joy/styles';
import { useEffect, useMemo, useRef } from 'react';
import { useUser } from '@client/app/contexts/UserContext';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { useComputeHashes, useCheckDuplicates } from '@client/app/hooks/data/dataLakeWizard';
// The name, its slug rule, and the duplicate-name hint moved to the source step (#824), so
// their imports live there now. tagPrefixIssue covers both prefix problems this step reports:
// the reserved namespace and an overlap with another lake's prefix.
import {
  deriveTagPrefixFromLakeName,
  isGeneratedLakeTagPrefix,
  submittedTagPrefix,
  tagPrefixIssue,
} from '@bike4mind/common';
import { useDuplicatePrefixLake } from '@client/app/hooks/data/dataLakes';
import { useWizardIdentityPreview } from '@client/app/hooks/data/useWizardIdentityPreview';
import { useWizardLakeSlug } from '@client/app/components/DataLakeWizard/useWizardLakeSlug';
import { EmbeddingBudgetEstimate } from '@client/app/components/DataLakeWizard/EmbeddingBudgetEstimate';
import DriveFolderEstimateSummary from './DriveFolderEstimateSummary';

export default function ConfigStep() {
  const theme = useTheme();
  const config = useDataLakeWizardStore(s => s.config);
  const setConfig = useDataLakeWizardStore(s => s.setConfig);
  const setTagPrefix = useDataLakeWizardStore(s => s.setTagPrefix);
  const targetLake = useDataLakeWizardStore(s => s.targetLake);
  const optionalSteps = useDataLakeWizardStore(s => s.optionalSteps);
  const allFiles = useDataLakeWizardStore(s => s.allFiles);
  const pendingDriveFolder = useDataLakeWizardStore(s => s.pendingDriveFolder);
  const duplicateCheckResults = useDataLakeWizardStore(s => s.duplicateCheckResults);
  // Append mode inherits the target lake's prefix, which by definition already coexists with it.
  // The overlap lookup needs the submitted form: normalizeTagPrefix drops a colon-less value,
  // so "acme" would match no lake and its collision with an existing "acme:" go unreported.
  const duplicatePrefixLake = useDuplicatePrefixLake(submittedTagPrefix(config.tagPrefix), !!targetLake);
  const adoptAutoTagPrefix = useDataLakeWizardStore(s => s.adoptAutoTagPrefix);
  const hashingProgress = useDataLakeWizardStore(s => s.hashingProgress);

  const isAdmin = useUser(s => s.isAdmin);

  const computeHashes = useComputeHashes();
  const checkDuplicates = useCheckDuplicates();

  // Name and slug are set on the source step; they appear here read-only in the summary.
  const slug = useWizardLakeSlug();
  // The slug-preview round trip also reports the first free tag prefix: an auto-derived one held by
  // a lake this form cannot see (archived, deleted, gated) is swapped for it; a typed one is only flagged.
  const { reusedLake, isAutoPrefix, suggestedTagPrefix, heldTypedPrefix } = useWizardIdentityPreview(true);

  useEffect(() => {
    if (isAutoPrefix && suggestedTagPrefix && suggestedTagPrefix !== config.tagPrefix) {
      adoptAutoTagPrefix(suggestedTagPrefix);
    }
  }, [isAutoPrefix, suggestedTagPrefix, config.tagPrefix, adoptAutoTagPrefix]);

  const prefixIssue =
    tagPrefixIssue(config.tagPrefix, duplicatePrefixLake) ??
    (heldTypedPrefix
      ? `This prefix is held by another lake (archived and deleted lakes keep theirs until purged). Try "${suggestedTagPrefix}".`
      : null);
  const derivedTagPrefix = deriveTagPrefixFromLakeName(config.name);
  const autoPickNote =
    isAutoPrefix &&
    !reusedLake &&
    derivedTagPrefix &&
    suggestedTagPrefix === config.tagPrefix &&
    config.tagPrefix !== derivedTagPrefix
      ? `"${derivedTagPrefix}" is held by another lake (archived and deleted lakes keep their prefix until purged), so this one uses "${config.tagPrefix}". If you meant an archived or deleted lake, restore or unarchive it instead.`
      : null;

  // The Tag Prefix's only editable home is here (the taxonomy step, its former competing
  // owner, was removed - AI tag suggestion now runs post-upload and never touches the prefix).
  // Append mode always inherits the target lake's.
  const prefixEditable = !targetLake;

  const autoTriggered = useRef(false);

  const includedFiles = allFiles.filter(f => !f.excluded);
  const includedCount = includedFiles.length;
  const duplicateCount = includedFiles.filter(f => f.isDuplicate).length;
  // The same set that will actually be embedded - a skipped duplicate uploads nothing, so the
  // cost estimate must use this arithmetic, not the raw included list. Memoized (keyed on the
  // store's own allFiles reference, not the fresh includedFiles/filesToEmbed arrays derived
  // above) so EmbeddingBudgetEstimate's own useMemo doesn't recompute on every unrelated render.
  const filesForEstimate = useMemo(() => {
    const eligible = allFiles.filter(f => !f.excluded);
    const toEmbed = config.conflictResolution === 'skip' ? eligible.filter(f => !f.isDuplicate) : eligible;
    return toEmbed.map(f => ({ name: f.relativePath, size: f.size }));
  }, [allFiles, config.conflictResolution]);

  // Auto-trigger hashing on first mount
  useEffect(() => {
    if (autoTriggered.current) return;
    if (hashingProgress.status === 'idle' && includedCount > 0) {
      autoTriggered.current = true;
      computeHashes.mutate();
    }
  }, []);

  // Auto-trigger dedup check after hashing completes
  useEffect(() => {
    if (hashingProgress.status === 'done' && !duplicateCheckResults && !checkDuplicates.isPending) {
      checkDuplicates.mutate();
    }
  }, [hashingProgress.status]);

  const generatedPrefix = !!targetLake && isGeneratedLakeTagPrefix(targetLake);
  const accessTagNote = targetLake?.requiredUserTag ? `access tag \u201c${targetLake.requiredUserTag}\u201d` : '';
  const hashPct = hashingProgress.total > 0 ? Math.round((hashingProgress.completed / hashingProgress.total) * 100) : 0;

  return (
    <Box data-testid="wizard-config-step" sx={{ flex: 1, p: 3, overflow: 'auto' }}>
      <Stack gap={2.5} sx={{ maxWidth: 560 }}>
        {/* Append mode: files go into the existing lake; identity fields are locked. */}
        {targetLake && (
          <Alert color="primary" variant="soft" data-testid="config-append-alert">
            <Box>
              <Typography level="title-sm">Adding files to “{targetLake.name}”</Typography>
              <Typography level="body-xs">
                These files join the existing lake
                {generatedPrefix ? (
                  accessTagNote && ` (${accessTagNote})`
                ) : (
                  <>
                    {' '}
                    (prefix <code>{targetLake.fileTagPrefix}</code>
                    {accessTagNote && `, ${accessTagNote}`})
                  </>
                )}
                {generatedPrefix
                  ? '. Its name and access tag can\u2019t be changed here - edit them in the lake\u2019s settings.'
                  : '. Name, prefix, and access tag can\u2019t be changed here - edit them in the lake\u2019s settings.'}
              </Typography>
            </Box>
          </Alert>
        )}

        {/* Hashing progress */}
        {hashingProgress.status === 'hashing' && (
          <Alert color="neutral" startDecorator={<CircularProgress size="sm" />}>
            <Box sx={{ flex: 1 }}>
              <Typography level="body-sm">Computing file hashes for deduplication... {hashPct}%</Typography>
              <LinearProgress determinate value={hashPct} sx={{ mt: 0.5, height: 4 }} />
            </Box>
          </Alert>
        )}

        {/* Dedup check in progress */}
        {checkDuplicates.isPending && (
          <Alert color="neutral" startDecorator={<CircularProgress size="sm" />}>
            Checking for duplicate files...
          </Alert>
        )}

        {/* Description */}
        <FormControl>
          <FormLabel>Description</FormLabel>
          <Textarea
            value={config.description}
            onChange={e => setConfig({ description: e.target.value })}
            placeholder="What is this data lake for?"
            minRows={2}
            maxRows={4}
          />
        </FormControl>

        {/* Tag Prefix - editable only in create mode (see prefixEditable), locked in append
            mode. Still reports a prefix problem even when locked, so an inherited value's
            issue is visible here rather than only disabling Start Upload. */}
        {/* A GitHub connector lake's gh-<hex> prefix is an internal key with nothing to edit. */}
        {!(generatedPrefix && !prefixIssue) && (
          <FormControl required={prefixEditable} error={!!prefixIssue}>
            <FormLabel>Tag Prefix</FormLabel>
            <Input
              data-testid="config-tag-prefix-input"
              value={config.tagPrefix}
              onChange={e => setTagPrefix(e.target.value)}
              onBlur={e => {
                const v = e.target.value.trim();
                if (v && !v.endsWith(':')) {
                  setTagPrefix(v + ':');
                }
              }}
              placeholder="e.g. legal:"
              sx={{ fontFamily: 'monospace' }}
              disabled={!prefixEditable}
            />
            <FormHelperText data-testid="datalake-config-tagprefix-help">
              {prefixIssue ??
                autoPickNote ??
                (prefixEditable
                  ? 'All tags will be prefixed with this (must end with ":"). Derived from the name - change it if you like.'
                  : 'Inherited from the existing data lake.')}
            </FormHelperText>
          </FormControl>
        )}

        {/* Required User Tag */}
        <FormControl>
          <FormLabel>Access Tag (optional)</FormLabel>
          <Input
            value={config.requiredUserTag}
            onChange={e => setConfig({ requiredUserTag: e.target.value })}
            placeholder="e.g. LegalTeam"
            disabled={!!targetLake}
          />
          <FormHelperText>
            If set, only users with this tag can access this data lake. Leave blank to keep it private to you (share it
            later from the lake&apos;s settings). Can be changed or removed there too.
          </FormHelperText>
        </FormControl>

        {/* Required Entitlement (optional) */}
        <FormControl>
          <FormLabel>Required Entitlement (optional)</FormLabel>
          <Input
            value={config.requiredEntitlement}
            onChange={e => setConfig({ requiredEntitlement: e.target.value })}
            placeholder="e.g. product:pro"
            disabled={!!targetLake}
            sx={{ fontFamily: 'monospace' }}
          />
          <FormHelperText>
            If set, users holding this entitlement key can access the lake (in addition to the access tag, if any). Must
            be namespaced (contain &quot;:&quot;). Leave blank for tag-only access.
          </FormHelperText>
        </FormControl>

        {/* Platform ownership - admin-only, create mode only (an existing lake's owner is not set here) */}
        {isAdmin && !targetLake && (
          <FormControl>
            <Checkbox
              data-testid="datalake-config-platform-checkbox"
              checked={!!config.platformLake}
              onChange={e => setConfig({ platformLake: e.target.checked })}
              label="Platform lake (owned by the platform, private until released)"
            />
          </FormControl>
        )}

        {/* Conflict Resolution — only show if duplicates found */}
        {duplicateCheckResults && duplicateCheckResults.duplicateCount > 0 && (
          <FormControl>
            <FormLabel>Duplicate File Handling</FormLabel>
            <Typography level="body-xs" color="warning" sx={{ mb: 1 }}>
              {duplicateCount} of {includedCount} files already exist in your knowledge base
            </Typography>
            <RadioGroup
              value={config.conflictResolution}
              onChange={e => setConfig({ conflictResolution: e.target.value as 'skip' | 'update' | 'duplicate' })}
            >
              <Radio value="skip" label="Skip duplicates (recommended)" />
              <Radio value="update" label="Re-upload and replace existing" />
              <Radio value="duplicate" label="Upload as new copies" />
            </RadioGroup>
          </FormControl>
        )}

        {/* Summary Card */}
        <Box
          sx={{
            p: 2,
            border: '1px solid',
            borderColor: 'divider',
            borderRadius: 'md',
            bgcolor: theme.palette.mode === 'dark' ? 'neutral.900' : 'neutral.50',
          }}
        >
          <Typography level="title-sm" sx={{ mb: 1 }}>
            Upload Summary
          </Typography>
          <Stack gap={0.5}>
            {/* Name is set on the source step; echo it here so the last screen before upload
                still shows what is about to be created. */}
            <Typography level="body-sm" data-testid="config-summary-name">
              {targetLake ? 'Adding to' : 'Name'}: <strong>{config.name || '-'}</strong>
              {slug && (
                <Typography component="span" level="body-xs" color="neutral">
                  {' '}
                  (<code>{slug}</code>)
                </Typography>
              )}
            </Typography>
            <Typography level="body-sm">
              Files to upload:{' '}
              <strong>
                {config.conflictResolution === 'skip'
                  ? (includedCount - duplicateCount).toLocaleString()
                  : includedCount.toLocaleString()}
              </strong>
              {config.conflictResolution === 'skip' && duplicateCount > 0 && (
                <Typography component="span" level="body-xs" color="neutral">
                  {' '}
                  ({duplicateCount} skipped)
                </Typography>
              )}
            </Typography>
            {pendingDriveFolder && <DriveFolderEstimateSummary driveFolderId={pendingDriveFolder.driveFolderId} />}
            {optionalSteps.taxonomy && !targetLake && (
              <Typography level="body-sm" color="neutral">
                AI tag suggestions will run in the background after upload - review them from the Data Lakes list.
              </Typography>
            )}
            {duplicateCheckResults && (
              <Typography level="body-sm" color={duplicateCheckResults.duplicateCount > 0 ? 'warning' : 'success'}>
                Duplicates: <strong>{duplicateCheckResults.duplicateCount}</strong>
                {duplicateCheckResults.duplicateCount > 0 && ` (will ${config.conflictResolution})`}
              </Typography>
            )}
            {!duplicateCheckResults && hashingProgress.status === 'done' && (
              <Typography level="body-sm" color="neutral">
                Duplicate check: pending...
              </Typography>
            )}
            <EmbeddingBudgetEstimate files={filesForEstimate} />
          </Stack>
        </Box>

        {/* Re-check button */}
        {duplicateCheckResults && (
          <Button
            variant="outlined"
            color="neutral"
            size="sm"
            loading={checkDuplicates.isPending}
            onClick={() => checkDuplicates.mutate()}
            sx={{ alignSelf: 'flex-start' }}
          >
            Re-check Duplicates
          </Button>
        )}
      </Stack>
    </Box>
  );
}
