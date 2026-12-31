import { useEffect, useId, useRef, useState } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Checkbox from '@mui/joy/Checkbox';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Textarea from '@mui/joy/Textarea';
import Typography from '@mui/joy/Typography';
import { DIRECT_BRIEF_MAX_LENGTH } from '@shared/directPrompt';
import type { ProductionDetail, ProductionProjectScan, ProductionsApi } from '@shared/productions';
import { studioColor } from '../design/studioTokens';
import { DisclosureButton } from './DisclosureButton';

export type ProjectReviewApi = Pick<ProductionsApi, 'projectScan' | 'importProject'>;

/** The brief text the scan suggests: name and tagline, then what the project is about. */
export function projectBriefText(scan: ProductionProjectScan): string {
  const head = [scan.name, scan.tagline].filter(Boolean).join(': ');
  const about = scan.summary && scan.summary !== scan.tagline ? scan.summary : '';
  return [head, about].filter(Boolean).join('. ').replace(/\.\.+/g, '.').slice(0, DIRECT_BRIEF_MAX_LENGTH);
}

/** `authored`: the director writes the shots from the folder's files. `scenes`: the built-in layouts show its brand and screens. */
export type LocalProjectUse = 'authored' | 'scenes';

/** What local clips will take from the linked folder, one line each, as localGeneration/keyFrameBrand.ts reads it. */
export function localProjectLines(scan: ProductionProjectScan, use: LocalProjectUse): string[] {
  const screens = scan.hasPage || !!scan.screenNames?.length;
  const parts = [
    ...(scan.colors.length ? ['colors'] : []),
    ...(scan.fontFamily ? ['font'] : []),
    ...(scan.logoName ? [`logo (${scan.logoName})`] : []),
    ...(use === 'scenes' && scan.hasPage ? ['page, as product screens'] : []),
    ...(use === 'scenes' && !scan.hasPage && scan.screenNames?.length
      ? [`product screens (${scan.screenNames.join(', ')})`]
      : []),
  ];
  if (use === 'authored') {
    return [
      "The director reads this folder and writes each shot as its own scene, from the project's real art, interface and wording.",
      parts.length
        ? `A shot it cannot write is drawn from a plain layout with this project's ${parts.join(', ')}.`
        : 'A shot it cannot write is drawn from a plain layout with only the brand kit.',
    ];
  }
  const lines = parts.length
    ? [
        `Local clips will use this project's ${parts.join(', ')} where the brand kit has none. The image files are not uploaded.`,
      ]
    : ['Nothing usable for local clips was found in this folder. They will use only the brand kit.'];
  if (!screens) {
    lines.push(
      'No app screenshots were found, so local clips cannot show the product UI from this folder. ' +
        'Add some to docs/screenshots, or add them here as product images.'
    );
  }
  return lines;
}

function foundSummary(scan: ProductionProjectScan): string {
  const colors = scan.colors.length;
  const found = [
    ...(scan.name ? [scan.name] : []),
    ...(colors ? [`${colors} ${colors === 1 ? 'color' : 'colors'}`] : []),
    ...(scan.fontFamily ? ['font'] : []),
    ...(scan.logoName ? ['logo'] : []),
    ...(scan.hasPage || scan.screenNames?.length ? ['screenshots'] : []),
  ];
  return found.join(', ') || 'No name or brand details found';
}

/**
 * What the local scan of the linked project folder found, for the user to review and edit before Direct starts:
 * the brief text, colours, font, logo and page screenshots. Nothing is saved until they apply it.
 */
export function ProjectReview({
  productionId,
  folder,
  api,
  disabled = false,
  localUse,
  onBrief,
  onImported,
  onBusyChange,
}: {
  productionId: string;
  /** The linked folder; a change scans again. */
  folder: string;
  api: Partial<ProjectReviewApi> | undefined;
  disabled?: boolean;
  /** Set when key frames or clips are made on this computer. */
  localUse?: LocalProjectUse;
  onBrief: (brief: string) => void;
  onImported?: (detail: ProductionDetail) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [scan, setScan] = useState<ProductionProjectScan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [brief, setBrief] = useState('');
  const [colors, setColors] = useState<string[]>([]);
  const [font, setFont] = useState('');
  const [logo, setLogo] = useState(false);
  const [screenshots, setScreenshots] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const live = useRef(true);
  const readScan = api?.projectScan;
  const importProject = api?.importProject;

  useEffect(() => {
    let current = true;
    live.current = true;
    setScan(null);
    setError(null);
    setOutcome([]);
    void readScan?.({ id: productionId })
      .then(result => {
        if (!current) return;
        if (!result.ok) {
          setError(result.error.message || 'Reading the project folder failed.');
          return;
        }
        const found = result.value;
        setScan(found);
        if (!found) return;
        setBrief(projectBriefText(found));
        setColors(found.colors);
        setFont(found.fontFamily ?? '');
        setLogo(!!found.logoName);
        setScreenshots(found.hasPage || !!found.screenNames?.length);
      })
      .catch((cause: unknown) => {
        if (current) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      current = false;
      live.current = false;
    };
  }, [readScan, productionId, folder]);

  if (!readScan || (!scan && !error)) return null;
  if (!scan) {
    return (
      <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid="studio-production-project-error">
        {error}
      </Typography>
    );
  }

  const apply = async () => {
    if (brief.trim()) onBrief(brief.trim());
    if (!importProject) return;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    setOutcome([]);
    try {
      const result = await importProject({
        id: productionId,
        colors,
        ...(font.trim() ? { fontFamily: font.trim() } : {}),
        logo,
        screenshots,
      });
      if (!live.current) return;
      if (!result.ok) {
        setError(result.error.message || 'Saving the project failed.');
        return;
      }
      const { screenFileIds, logoFileId, skipped, detail } = result.value;
      const saved = [
        ...(screenFileIds.length ? [`${screenFileIds.length} screenshot(s) added to the brand kit.`] : []),
        ...(logoFileId && logo ? ['Logo added to the brand kit.'] : []),
      ];
      setOutcome([...saved, ...skipped]);
      onImported?.(detail);
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (live.current) setBusy(false);
      onBusyChange?.(false);
    }
  };

  const off = disabled || busy;
  const content = (
    <Stack id={contentId} spacing={0.75}>
      {localUse && (
        <Stack spacing={0.25} data-testid="studio-production-project-local-use">
          {localProjectLines(scan, localUse).map(line => (
            <Typography key={line} level="body-xs">
              {line}
            </Typography>
          ))}
        </Stack>
      )}
      <Textarea
        minRows={2}
        value={brief}
        disabled={off}
        onChange={event => setBrief(event.target.value.slice(0, DIRECT_BRIEF_MAX_LENGTH))}
        slotProps={{
          textarea: { 'aria-label': 'Project brief', 'data-testid': 'studio-production-project-brief-input' },
        }}
      />
      {scan.copy.length > 0 && (
        <Typography level="body-xs" data-testid="studio-production-project-copy">
          {`Copy: ${scan.copy.map(line => `"${line}"`).join(', ')}`}
        </Typography>
      )}
      {scan.colors.length > 0 && (
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap data-testid="studio-production-project-colors">
          {scan.colors.map(color => (
            <Checkbox
              key={color}
              size="sm"
              disabled={off}
              checked={colors.includes(color)}
              onChange={event =>
                setColors(current =>
                  event.target.checked
                    ? scan.colors.filter(c => c === color || current.includes(c))
                    : current.filter(c => c !== color)
                )
              }
              label={
                <Stack direction="row" spacing={0.5} alignItems="center">
                  <Box
                    sx={{
                      width: 14,
                      height: 14,
                      borderRadius: '50%',
                      bgcolor: color,
                      border: '1px solid',
                      borderColor: studioColor('hairline'),
                    }}
                  />
                  <Typography level="body-xs">{color}</Typography>
                </Stack>
              }
              slotProps={{ input: { 'data-testid': `studio-production-project-color-${color.slice(1)}-checkbox` } }}
            />
          ))}
        </Stack>
      )}
      <Input
        size="sm"
        value={font}
        disabled={off}
        placeholder="Font"
        onChange={event => setFont(event.target.value.slice(0, 100))}
        slotProps={{ input: { 'aria-label': 'Font', 'data-testid': 'studio-production-project-font-input' } }}
      />
      {scan.logoName && (
        <Checkbox
          size="sm"
          disabled={off}
          checked={logo}
          onChange={event => setLogo(event.target.checked)}
          label={`Use the logo (${scan.logoName})`}
          slotProps={{ input: { 'data-testid': 'studio-production-project-logo-checkbox' } }}
        />
      )}
      {(scan.hasPage || !!scan.screenNames?.length) && (
        <Checkbox
          size="sm"
          disabled={off}
          checked={screenshots}
          onChange={event => setScreenshots(event.target.checked)}
          label={
            scan.hasPage
              ? 'Screenshot the project page as references'
              : `Use the project screenshots as references (${scan.screenNames?.join(', ')})`
          }
          slotProps={{ input: { 'data-testid': 'studio-production-project-screens-checkbox' } }}
        />
      )}
      <Button
        size="sm"
        variant="soft"
        loading={busy}
        disabled={disabled}
        onClick={() => void apply()}
        sx={{ alignSelf: 'flex-start', whiteSpace: 'nowrap' }}
        data-testid="studio-production-project-apply-btn"
      >
        Add to brief and brand kit
      </Button>
      <Typography
        level="body-xs"
        sx={{ color: studioColor('text-muted') }}
        data-testid="studio-production-project-upload-note"
      >
        {logo || screenshots
          ? 'Read on this computer. Adding saves these details to this production and uploads the ticked logo and screenshots.'
          : 'Read on this computer. Adding saves these details to this production; no files are uploaded.'}
      </Typography>
    </Stack>
  );

  return (
    <Stack spacing={0.75} data-testid="studio-production-project-review">
      <DisclosureButton
        title="Project details"
        summary={busy ? 'Adding...' : foundSummary(scan)}
        open={open}
        controls={contentId}
        onToggle={() => setOpen(current => !current)}
        testId="studio-production-project-toggle-btn"
        summaryTestId="studio-production-project-summary"
      />
      {open && content}
      {outcome.map(line => (
        <Typography key={line} level="body-xs" data-testid="studio-production-project-outcome">
          {line}
        </Typography>
      ))}
      {error && (
        <Typography level="body-xs" sx={{ color: studioColor('danger') }} data-testid="studio-production-project-error">
          {error}
        </Typography>
      )}
    </Stack>
  );
}
