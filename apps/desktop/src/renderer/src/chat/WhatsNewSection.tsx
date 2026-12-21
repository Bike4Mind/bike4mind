import { useEffect, useRef, useState } from 'react';
import Button from '@mui/joy/Button';
import Chip from '@mui/joy/Chip';
import Skeleton from '@mui/joy/Skeleton';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { WHATS_NEW_CATEGORIES, type WhatsNewCategory, type WhatsNewFile, type WhatsNewVersion } from '@shared/whatsNew';
import { NO_USER_FACING_CHANGES, initialVersions, isSameCore } from '@shared/whatsNewNotes';
import { ExternalLinkIcon } from './icons';
import { BUNDLED_WHATS_NEW, takeWhatsNewReveal, useWhatsNewLaunch } from './whatsNewData';

const CATEGORY_LABEL: Record<WhatsNewCategory, string> = { new: 'New', improved: 'Improved', fixed: 'Fixed' };
const CATEGORY_COLOR: Record<WhatsNewCategory, 'success' | 'primary' | 'warning'> = {
  new: 'success',
  improved: 'primary',
  fixed: 'warning',
};

/** YYYY-MM-DD read as a local calendar day; `new Date(iso)` would read UTC and can land a day early. */
function formatDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString();
}

/**
 * The bundled release notes, under the update controls on Settings > About.
 *
 * Opens on the installed version plus any shipped since the last run; the rest of the bundle is a
 * click away. The notes are bundled, so only the launch info (which versions to open on) can fail.
 */
export function WhatsNewSection({
  currentVersion,
  releaseUrl,
  notes = BUNDLED_WHATS_NEW,
}: {
  currentVersion: string;
  releaseUrl: string | null;
  notes?: WhatsNewFile;
}) {
  const { state, retry } = useWhatsNewLaunch();
  const [showAll, setShowAll] = useState(false);
  const section = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (takeWhatsNewReveal()) section.current?.scrollIntoView?.({ block: 'start' });
  }, []);

  const launch = state.status === 'ready' ? state.launch : null;
  const installed = launch?.currentVersion || currentVersion;
  const initial = initialVersions(notes, installed, launch?.previousVersion ?? null);
  const shown = showAll ? notes.versions : initial;
  const hiddenCount = notes.versions.length - initial.length;

  return (
    <Stack spacing={1.5} ref={section} data-testid="whats-new-section">
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <Typography level="title-sm" sx={{ flex: 1, minWidth: 0 }}>
          What&apos;s new
        </Typography>
        {releaseUrl && (
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            endDecorator={<ExternalLinkIcon />}
            onClick={() => void window.b4m.shell.openExternal(releaseUrl)}
            data-testid="update-release-notes-btn"
          >
            View on GitHub
          </Button>
        )}
      </Stack>

      {notes.versions.length === 0 ? (
        <Typography level="body-sm" textColor="text.tertiary" data-testid="whats-new-empty-text">
          No release notes are bundled with this build.
        </Typography>
      ) : (
        <>
          {state.status === 'loading' && (
            <Stack spacing={0.75} data-testid="whats-new-loading">
              <Skeleton variant="text" level="body-sm" />
              <Skeleton variant="text" level="body-sm" />
              <Skeleton variant="text" level="body-sm" sx={{ width: '60%' }} />
            </Stack>
          )}
          {state.status === 'error' && (
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }} data-testid="whats-new-error">
              <Typography level="body-sm" color="danger" sx={{ flex: 1, minWidth: 0 }}>
                Couldn&apos;t load what&apos;s new.
              </Typography>
              <Button size="sm" variant="outlined" color="neutral" onClick={retry} data-testid="whats-new-retry-btn">
                Try again
              </Button>
            </Stack>
          )}
          {state.status !== 'loading' &&
            shown.map(version => (
              <VersionNotes
                key={version.version}
                version={version}
                installed={isSameCore(version.version, installed)}
              />
            ))}
          {state.status !== 'loading' && !showAll && hiddenCount > 0 && (
            <Button
              size="sm"
              variant="plain"
              color="neutral"
              onClick={() => setShowAll(true)}
              sx={{ alignSelf: 'flex-start' }}
              data-testid="whats-new-show-older-btn"
            >
              Show older versions
            </Button>
          )}
        </>
      )}
    </Stack>
  );
}

function VersionNotes({ version, installed }: { version: WhatsNewVersion; installed: boolean }) {
  const categories = WHATS_NEW_CATEGORIES.map(category => ({
    category,
    entries: version.entries.filter(entry => entry.category === category),
  })).filter(group => group.entries.length > 0);

  return (
    <Stack spacing={1} data-testid="whats-new-version" data-version={version.version}>
      <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" sx={{ alignItems: 'center' }}>
        <Typography level="body-sm" sx={{ fontWeight: 'lg' }}>
          {version.version}
        </Typography>
        <Typography level="body-xs" textColor="text.tertiary">
          {formatDate(version.date)}
        </Typography>
        {installed && (
          <Chip size="sm" variant="soft" color="neutral" data-testid="whats-new-installed-chip">
            You&apos;re on this version
          </Chip>
        )}
      </Stack>
      {categories.length === 0 ? (
        <Typography level="body-sm" textColor="text.tertiary" data-testid="whats-new-no-changes-text">
          {NO_USER_FACING_CHANGES}
        </Typography>
      ) : (
        categories.map(({ category, entries }) => (
          <Stack key={category} spacing={0.5} data-testid={`whats-new-category-${category}`}>
            <Chip size="sm" variant="soft" color={CATEGORY_COLOR[category]} sx={{ alignSelf: 'flex-start' }}>
              {CATEGORY_LABEL[category]}
            </Chip>
            <Typography component="ul" level="body-sm" sx={{ m: 0, pl: 2.5 }}>
              {entries.map((entry, index) => (
                <li key={index}>{entry.text}</li>
              ))}
            </Typography>
          </Stack>
        ))
      )}
    </Stack>
  );
}
