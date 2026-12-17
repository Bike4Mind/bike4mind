import { useEffect, useState } from 'react';
import {
  Box,
  Button,
  Divider,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormHelperText,
  FormLabel,
  Input,
  Modal,
  ModalDialog,
  Stack,
  Switch,
  Typography,
} from '@mui/joy';
import { useUser } from '@client/app/contexts/UserContext';
import {
  serverRefusalMessage,
  useGetDataLake,
  useSetPlatformLakeAccess,
  useSetPlatformLakeBudget,
  useSetPlatformLakeRelease,
  useTransferLakeToPlatform,
} from '@client/app/hooks/data/dataLakes';

const T = 'lake-settings-platform';

/** '' is "not set"; anything else must be a finite number of zero or more. */
function parseUsd(raw: string): { value: number | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (trimmed === '') return { value: null, invalid: false };
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? { value: n, invalid: false } : { value: null, invalid: true };
}

function ErrorText({ testId, message }: { testId: string; message: string | null }) {
  if (!message) return null;
  return (
    <FormHelperText data-testid={testId} sx={{ color: 'danger.plainColor' }}>
      {message}
    </FormHelperText>
  );
}

/**
 * Platform lake controls for admins: transfer a personal lake, and on a platform lake the release
 * switch, read access and research budget. The API refuses non-admins; this only keeps the controls
 * out of their way.
 */
export function PlatformLakeSection({ lakeId }: { lakeId: string }) {
  const isAdmin = useUser(state => state.isAdmin);
  const { data: lake } = useGetDataLake(lakeId, !!isAdmin);

  const transfer = useTransferLakeToPlatform();
  const access = useSetPlatformLakeAccess();
  const release = useSetPlatformLakeRelease();
  const budget = useSetPlatformLakeBudget();

  const [transferOpen, setTransferOpen] = useState(false);
  const [transferBudget, setTransferBudget] = useState('');
  const [releaseOpen, setReleaseOpen] = useState(false);
  const [isPublic, setIsPublic] = useState(false);
  const [userTag, setUserTag] = useState('');
  const [entitlement, setEntitlement] = useState('');
  const [budgetText, setBudgetText] = useState('');

  const serverPublic = lake?.isPublic ?? false;
  const serverTag = lake?.requiredUserTag ?? '';
  const serverEntitlement = lake?.requiredEntitlement ?? '';
  const serverBudget = lake?.researchBudgetMonthlyUsd;
  useEffect(() => {
    setIsPublic(serverPublic);
    setUserTag(serverTag);
    setEntitlement(serverEntitlement);
  }, [lakeId, serverPublic, serverTag, serverEntitlement]);
  useEffect(() => {
    setBudgetText(serverBudget === undefined ? '' : String(serverBudget));
  }, [lakeId, serverBudget]);
  useEffect(() => {
    setTransferOpen(false);
    setReleaseOpen(false);
    transfer.reset();
    release.reset();
    // Reset on lake change only; the mutation objects are new every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lakeId]);

  if (!isAdmin || !lake) return null;

  const isPlatform = lake.ownerKind === 'platform';
  const canTransfer = !isPlatform && !lake.organizationId && !!lake.viewer?.isOwn;
  if (!isPlatform && !canTransfer) return null;

  const released = !!lake.releasedAt;
  const transferBudgetParsed = parseUsd(transferBudget);
  const budgetParsed = parseUsd(budgetText);
  const accessDirty =
    isPublic !== serverPublic || userTag.trim() !== serverTag || entitlement.trim() !== serverEntitlement;

  const closeTransfer = () => {
    setTransferOpen(false);
    transfer.reset();
  };
  const closeRelease = () => {
    setReleaseOpen(false);
    release.reset();
  };

  return (
    <Stack gap={1.5} data-testid={`${T}-section`}>
      <Divider />
      <Typography level="title-sm">Platform</Typography>

      {canTransfer && (
        <Box>
          <Typography level="body-sm" sx={{ mb: 1 }}>
            Move this lake to platform ownership. It then belongs to the platform, not to you.
          </Typography>
          <Button
            variant="outlined"
            color="neutral"
            onClick={() => setTransferOpen(true)}
            data-testid={`${T}-transfer-btn`}
          >
            Transfer to platform
          </Button>
        </Box>
      )}

      {isPlatform && (
        <>
          <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <Box>
              <FormLabel>Release</FormLabel>
              <FormHelperText data-testid={`${T}-release-state`} sx={{ mt: 0 }}>
                {released
                  ? `Released on ${new Date(lake.releasedAt as unknown as string).toLocaleDateString()}`
                  : 'Private'}
              </FormHelperText>
            </Box>
            <Button
              variant="outlined"
              color={released ? 'warning' : 'primary'}
              onClick={() => setReleaseOpen(true)}
              data-testid={`${T}-${released ? 'pullback' : 'release'}-btn`}
            >
              {released ? 'Pull back' : 'Release'}
            </Button>
          </FormControl>

          <FormControl orientation="horizontal" sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
            <Box>
              <FormLabel>Public</FormLabel>
              <FormHelperText sx={{ mt: 0 }}>
                Readable by everyone once released. A lake with a tag or entitlement gate cannot be public.
              </FormHelperText>
            </Box>
            <Switch
              checked={isPublic}
              onChange={e => setIsPublic(e.target.checked)}
              slotProps={{ input: { 'data-testid': `${T}-access-public-toggle` } }}
            />
          </FormControl>
          <FormControl>
            <FormLabel>Required user tag</FormLabel>
            <Input
              value={userTag}
              onChange={e => setUserTag(e.target.value)}
              placeholder="e.g. LegalTeam"
              slotProps={{ input: { 'data-testid': `${T}-access-usertag-input` } }}
            />
          </FormControl>
          <FormControl>
            <FormLabel>Required entitlement</FormLabel>
            <Input
              value={entitlement}
              onChange={e => setEntitlement(e.target.value)}
              placeholder="e.g. product:pro"
              slotProps={{ input: { 'data-testid': `${T}-access-entitlement-input` } }}
            />
            <FormHelperText>
              These take effect once the lake is released. While Private, only curators read it.
            </FormHelperText>
            <ErrorText
              testId={`${T}-access-error`}
              message={access.isError ? serverRefusalMessage(access.error) || 'Read access was not changed.' : null}
            />
          </FormControl>
          <Box>
            <Button
              variant="solid"
              color="primary"
              size="sm"
              loading={access.isPending}
              disabled={!accessDirty}
              onClick={() =>
                access.mutate({
                  id: lake.id,
                  isPublic,
                  requiredUserTag: userTag.trim() || null,
                  requiredEntitlement: entitlement.trim() || null,
                })
              }
              data-testid={`${T}-access-save-btn`}
            >
              Save read access
            </Button>
          </Box>

          <FormControl error={budgetParsed.invalid}>
            <FormLabel>Monthly research budget (USD)</FormLabel>
            <Input
              type="number"
              value={budgetText}
              onChange={e => setBudgetText(e.target.value)}
              placeholder="Default"
              slotProps={{ input: { min: 0, step: 'any', 'data-testid': `${T}-budget-input` } }}
            />
            <FormHelperText>
              {budgetParsed.invalid
                ? 'Enter zero or more, or leave blank for the default.'
                : 'Leave blank to use the platform default.'}
            </FormHelperText>
            <ErrorText
              testId={`${T}-budget-error`}
              message={budget.isError ? serverRefusalMessage(budget.error) || 'The budget was not changed.' : null}
            />
          </FormControl>
          <Box>
            <Button
              variant="solid"
              color="primary"
              size="sm"
              loading={budget.isPending}
              disabled={budgetParsed.invalid}
              onClick={() => budget.mutate({ id: lake.id, researchBudgetMonthlyUsd: budgetParsed.value })}
              data-testid={`${T}-budget-save-btn`}
            >
              Save budget
            </Button>
          </Box>
        </>
      )}

      <Modal open={transferOpen} onClose={closeTransfer}>
        <ModalDialog role="alertdialog" data-testid={`${T}-transfer-dialog`} sx={{ maxWidth: '30rem' }}>
          <DialogTitle>Transfer {lake.name} to the platform?</DialogTitle>
          <DialogContent>
            <Stack gap={1.5}>
              <Typography level="body-sm">
                The platform becomes this lake&apos;s owner and you become a curator. Its files become platform content
                and survive erasure of your account. This cannot be undone from this screen.
              </Typography>
              <FormControl error={transferBudgetParsed.invalid}>
                <FormLabel>Monthly research budget (USD, optional)</FormLabel>
                <Input
                  type="number"
                  value={transferBudget}
                  onChange={e => setTransferBudget(e.target.value)}
                  placeholder="Default"
                  slotProps={{ input: { min: 0, step: 'any', 'data-testid': `${T}-transfer-budget-input` } }}
                />
              </FormControl>
              <ErrorText
                testId={`${T}-transfer-error`}
                message={
                  transfer.isError ? serverRefusalMessage(transfer.error) || 'The lake was not transferred.' : null
                }
              />
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button
              variant="solid"
              color="danger"
              loading={transfer.isPending}
              disabled={transferBudgetParsed.invalid}
              onClick={() =>
                transfer.mutate(
                  {
                    id: lake.id,
                    ...(transferBudgetParsed.value !== null ? { budgetUsd: transferBudgetParsed.value } : {}),
                  },
                  { onSuccess: closeTransfer }
                )
              }
              data-testid={`${T}-transfer-confirm-btn`}
            >
              Transfer to platform
            </Button>
            <Button variant="plain" color="neutral" onClick={closeTransfer} data-testid={`${T}-transfer-cancel-btn`}>
              Cancel
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>

      <Modal open={releaseOpen} onClose={closeRelease}>
        <ModalDialog role="alertdialog" data-testid={`${T}-release-dialog`} sx={{ maxWidth: '28rem' }}>
          <DialogTitle>{released ? 'Pull this lake back?' : 'Release this lake?'}</DialogTitle>
          <DialogContent>
            <Stack gap={1.5}>
              <Typography level="body-sm">
                {released
                  ? 'The lake goes back to Private. Only curators can read it until it is released again.'
                  : 'The lake becomes readable to the audience set under read access. A draft lake is made active first.'}
              </Typography>
              <ErrorText
                testId={`${T}-release-error`}
                message={
                  release.isError ? serverRefusalMessage(release.error) || 'The release state was not changed.' : null
                }
              />
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button
              variant="solid"
              color={released ? 'warning' : 'primary'}
              loading={release.isPending}
              onClick={() => release.mutate({ id: lake.id, released: !released }, { onSuccess: closeRelease })}
              data-testid={`${T}-release-confirm-btn`}
            >
              {released ? 'Pull back' : 'Release'}
            </Button>
            <Button variant="plain" color="neutral" onClick={closeRelease} data-testid={`${T}-release-cancel-btn`}>
              Cancel
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
    </Stack>
  );
}
