import React, { useState } from 'react';
import {
  Alert,
  Autocomplete,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormLabel,
  Modal,
  ModalDialog,
  Option,
  Select,
  Typography,
} from '@mui/joy';
import type { OrgArtifactSummary } from '@bike4mind/common';
import { useArtifactLibrary } from '@client/app/hooks/data/artifacts';
import {
  isVersionReplacedError,
  useOrgArtifactMutations,
  useOrgArtifactPreview,
  useOwnArtifactVersionNumbers,
} from '@client/app/hooks/data/orgArtifacts';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';
import { apiErrorMessage } from '@client/app/components/artifacts/library/ArtifactManageAccessModal';
import { displayTitle } from '@client/app/components/artifacts/library/useArtifactActions';
import { LoadError } from './LoadError';
import { OrgArtifactPreviewModal } from './OrgArtifactPreviewModal';

type OwnArtifact = { id: string; title: string; version: number };

export type UpdateOrgArtifactDialogProps = {
  artifact: OrgArtifactSummary;
  /** The version on the caller's screen: what this update replaces. */
  baseVersion: number;
  onClose: () => void;
  onUpdated: (version: number) => void;
  /** Someone else updated first, and the caller wants to see that. */
  onShowTheirs: () => void;
};

/** Replaces what everyone with access sees by a version of one of the caller's own artifacts. */
export function UpdateOrgArtifactDialog({
  artifact,
  baseVersion,
  onClose,
  onUpdated,
  onShowTheirs,
}: UpdateOrgArtifactDialogProps) {
  const { value: search, debouncedValue: debouncedSearch, setValue: setSearch } = useDebounceValue('', 300);
  const [chosen, setChosen] = useState<OwnArtifact | null>(null);
  const [chosenVersion, setChosenVersion] = useState<number | null>(null);
  const [isPreviewing, setIsPreviewing] = useState(false);

  // The field holds the chosen title once one is picked; that is not a search.
  const query = chosen && debouncedSearch === chosen.title ? '' : debouncedSearch.trim();
  const library = useArtifactLibrary({ search: query, type: ['html'] });
  const options = (library.data?.pages ?? [])
    .flatMap(page => page.artifacts)
    .flatMap((row): OwnArtifact[] =>
      row.rowKind === 'artifact' ? [{ id: row.id, title: displayTitle(row.title), version: row.version ?? 1 }] : []
    );
  const {
    versions,
    hasFailed: versionsFailed,
    retry: retryVersions,
  } = useOwnArtifactVersionNumbers(chosen?.id ?? null, chosen?.version ?? 1);
  const version = chosenVersion ?? chosen?.version ?? 1;
  const preview = useOrgArtifactPreview(
    chosen ? { artifactId: chosen.id, version, organizationId: artifact.organization.id } : null
  );
  const { update } = useOrgArtifactMutations();
  const wasReplaced = isVersionReplacedError(update.error);

  const choose = (next: OwnArtifact | null) => {
    setChosen(next);
    setChosenVersion(null);
    update.reset();
  };
  const onUpdate = () =>
    chosen &&
    update.mutate(
      { id: artifact.id, artifactId: chosen.id, version, baseVersion },
      { onSuccess: ({ currentVersion }) => onUpdated(currentVersion) }
    );

  return (
    <>
      <Modal open onClose={update.isPending ? undefined : onClose}>
        <ModalDialog size="sm" sx={{ width: '26rem', maxWidth: '100%' }} data-testid="org-artifact-update-dialog">
          <DialogTitle>Update {artifact.title}</DialogTitle>
          <DialogContent sx={{ gap: 1.5 }}>
            <Typography level="body-sm">Everyone with access sees this version.</Typography>
            <FormControl size="sm">
              <FormLabel>Choose one of your artifacts</FormLabel>
              <Autocomplete
                size="sm"
                options={options}
                value={chosen}
                inputValue={search}
                loading={library.isFetching}
                noOptionsText={library.isError ? "Couldn't load this." : 'No HTML artifacts found'}
                // The server already searched, and two artifacts can share a title.
                filterOptions={found => found}
                getOptionLabel={option => option.title}
                getOptionKey={option => option.id}
                isOptionEqualToValue={(option, value) => option.id === value.id}
                onChange={(_event, next) => choose(next)}
                onInputChange={(_event, next) => setSearch(next)}
                slotProps={{
                  input: { 'data-testid': 'org-artifact-update-artifact-input' } as Record<string, unknown>,
                }}
              />
            </FormControl>
            {library.isError && <LoadError onRetry={() => void library.refetch()} />}
            {chosen && (
              <FormControl size="sm">
                <FormLabel>Version</FormLabel>
                <Select
                  size="sm"
                  value={version}
                  onChange={(event, next) => {
                    if (!event || next === null) return;
                    setChosenVersion(next);
                    update.reset();
                  }}
                  slotProps={{
                    button: { 'data-testid': 'org-artifact-update-version-select' } as Record<string, unknown>,
                    listbox: { sx: { maxHeight: '15rem' } },
                  }}
                >
                  {versions.map(number => (
                    <Option key={number} value={number}>
                      {`Version ${number}${number === versions[0] ? ', latest' : ''}`}
                    </Option>
                  ))}
                </Select>
              </FormControl>
            )}
            {chosen && versionsFailed && <LoadError onRetry={retryVersions} />}
            {(update.error || preview.error) && (
              <Alert
                color={wasReplaced ? 'warning' : 'danger'}
                size="sm"
                role="alert"
                // The theme's warning text is orange on tan, too faint to read in light mode.
                sx={wasReplaced ? { color: 'text.primary' } : undefined}
                data-testid="org-artifact-update-error"
              >
                {apiErrorMessage(update.error ?? preview.error, 'Could not update this artifact')}
              </Alert>
            )}
          </DialogContent>
          <DialogActions>
            {wasReplaced ? (
              <Button onClick={onShowTheirs} data-testid="org-artifact-update-show-theirs-btn">
                Show their version
              </Button>
            ) : (
              <>
                <Button
                  loading={update.isPending}
                  disabled={!chosen || !preview.data}
                  onClick={onUpdate}
                  data-testid="org-artifact-update-confirm-btn"
                >
                  Update
                </Button>
                <Button
                  variant="outlined"
                  color="neutral"
                  loading={preview.isFetching}
                  disabled={!preview.data}
                  onClick={() => setIsPreviewing(true)}
                  data-testid="org-artifact-update-preview-btn"
                >
                  Preview
                </Button>
              </>
            )}
            <Button variant="plain" color="neutral" onClick={onClose} disabled={update.isPending}>
              Cancel
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
      <OrgArtifactPreviewModal
        title={chosen?.title ?? ''}
        document={isPreviewing && preview.data ? preview.data.document : null}
        onClose={() => setIsPreviewing(false)}
      />
    </>
  );
}
