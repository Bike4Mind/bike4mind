import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import Alert from '@mui/joy/Alert';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Dropdown from '@mui/joy/Dropdown';
import IconButton from '@mui/joy/IconButton';
import Link from '@mui/joy/Link';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Stack from '@mui/joy/Stack';
import ToggleButtonGroup from '@mui/joy/ToggleButtonGroup';
import Tooltip from '@mui/joy/Tooltip';
import Typography from '@mui/joy/Typography';
import { useTheme } from '@mui/joy/styles';
import type { ChatArtifact } from '@shared/chat';
import { ArtifactCard, RENDERED_TYPES, SaveStatus, TYPE_LABEL } from './ArtifactCard';
import { ArtifactPublishControl } from './ArtifactPublishControl';
import { CodeBody } from './FilePane';
import {
  ArrowLeftIcon,
  CaretDownIcon,
  CheckIcon,
  ClockIcon,
  CloseIcon,
  CopyIcon,
  GlobeIcon,
  WarningIcon,
} from './icons';
import { thinScrollbarSx } from './layout';
import { versionTime } from './model3d/ModelVersionStrip';
import { ResizeHandle } from './ResizeHandle';
import {
  ARTIFACT_PANE_MIN_WIDTH,
  ARTIFACT_PANE_WIDTH,
  artifactPaneMaxWidth,
  clampArtifactPaneWidth,
  isArtifactPaneNarrow,
  readArtifactPaneWidth,
  writeArtifactPaneWidth,
} from './artifactPaneWidth';
import { shownVersion } from './artifactPaneState';
import type { SessionArtifact } from './sessionArtifacts';

/** How long "Copied" stays on the button, in ms. */
const COPIED_MS = 2000;

const CODE_LANGUAGE: Record<string, string> = {
  html: 'markup',
  svg: 'markup',
  react: 'jsx',
  recharts: 'jsx',
  python: 'python',
};

/** The Prism language for an artifact's source: its own language when it names one, else by type. */
export function artifactLanguage(artifact: Pick<ChatArtifact, 'type' | 'language'>): string {
  return artifact.language || CODE_LANGUAGE[artifact.type] || 'text';
}

/** "HTML \u00b7 v1 of 2", with "latest" on the newest; just the type when there is one version. */
export function artifactSubLine(type: string, number: number, count: number): string {
  const label = TYPE_LABEL[type] ?? type;
  if (count <= 1) return label;
  return [label, `v${number} of ${count}`, ...(number === count ? ['latest'] : [])].join(' \u00b7 ');
}

/**
 * One artifact of the conversation, beside it: its drawing or its source, any of its versions.
 * Read-only; ChatShell owns which artifact and version is open.
 */
export function ArtifactPane({
  entry,
  shownId,
  conversation,
  onSelect,
  onClose,
  onOpenInBrowser,
  focusOnOpen = false,
  onOpenFocused,
}: {
  entry: SessionArtifact;
  /** The version to show, or null to follow the latest. */
  shownId: string | null;
  conversation: RefObject<HTMLElement | null>;
  onSelect: (artifactId: string | null) => void;
  onClose: () => void;
  onOpenInBrowser?: (artifact: ChatArtifact) => void;
  /** Set by a user open only, so a remount on returning to the conversation leaves focus alone. */
  focusOnOpen?: boolean;
  onOpenFocused?: () => void;
}) {
  const mode = useTheme().palette.mode === 'dark' ? 'dark' : 'light';
  const version = shownVersion(entry, shownId);
  const { artifact } = version;
  const count = entry.versions.length;
  const isLatest = version.number === count;
  const [menuOpen, setMenuOpen] = useState(false);
  const [width, setWidth] = useState(readArtifactPaneWidth);
  const [dragging, setDragging] = useState(false);
  const [limit, setLimit] = useState(() => artifactPaneMaxWidth(window.innerWidth, Number.POSITIVE_INFINITY));
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  // Set when the room beside the chat is under the pane's minimum: the pane then covers the
  // conversation's own box, which stays mounted underneath so its scroll position survives.
  const [cover, setCover] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const covering = useRef(false);
  const clamp = useCallback((next: number) => clampArtifactPaneWidth(next, limit), [limit]);
  // Tied to the artifact key so opening a different artifact starts on Preview again.
  const [codeFor, setCodeFor] = useState<string | null>(null);
  if (codeFor !== null && codeFor !== entry.key) setCodeFor(null);
  // Keyed by id so a failure belongs to the version that had it, and switching versions clears it.
  const [failure, setFailure] = useState<{ id: string; note: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const failureNote = failure?.id === artifact.id ? failure.note : undefined;
  const canPreview = RENDERED_TYPES.has(artifact.type);
  const view = canPreview && !failureNote && codeFor !== entry.key ? 'preview' : 'code';

  const onFailureChange = useCallback(
    (note: string | undefined) => {
      setFailure(current => (note ? { id: artifact.id, note } : current?.id === artifact.id ? null : current));
    },
    [artifact.id]
  );

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // The pane and the conversation split what the sidebar and other panes leave; see FilePane.
  useLayoutEffect(() => {
    const measure = () => {
      const rect = conversation.current?.getBoundingClientRect();
      const own = pane?.getBoundingClientRect().width ?? 0;
      // Covering, the pane takes no width from the row, so the conversation alone is the room.
      const shared = rect === undefined ? Number.POSITIVE_INFINITY : rect.width + (covering.current ? 0 : own);
      const max = artifactPaneMaxWidth(window.innerWidth, shared);
      covering.current = rect !== undefined && isArtifactPaneNarrow(max);
      setLimit(max);
      setCover(
        covering.current && rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null
      );
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (conversation.current) observer?.observe(conversation.current);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [conversation, pane]);

  const titleRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusOnOpen) return;
    titleRef.current?.focus({ preventScroll: true });
    onOpenFocused?.();
  }, [focusOnOpen, onOpenFocused]);

  // Covered, the conversation is out of the tab order and the accessibility tree.
  const covered = cover !== null;
  useLayoutEffect(() => {
    const column = conversation.current;
    if (!covered || !column) return;
    column.inert = true;
    return () => {
      column.inert = false;
    };
  }, [covered, conversation]);

  const shown = Math.min(width, limit);
  // Matches the transcript card's Share: hidden on a web-mirrored reply and on a failed drawing.
  const share = !failureNote && !version.mirrored;

  return (
    <Stack
      ref={setPane}
      role="complementary"
      aria-label={`Artifact: ${artifact.title}`}
      style={cover ? { position: 'fixed', ...cover } : { width: shown }}
      sx={{
        position: 'relative',
        flexShrink: 0,
        ...(cover ? { zIndex: 20 } : { borderLeft: '1px solid', borderColor: 'divider' }),
        bgcolor: 'background.level1',
        height: '100%',
        minHeight: 0,
      }}
      // Bound to the pane, so the composer's own Esc is untouched; a portalled menu's keys still
      // bubble here through React, so an open version menu keeps its Esc to itself.
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || menuOpen) return;
        event.preventDefault();
        onClose();
      }}
      data-testid="artifact-pane"
      data-artifact-id={artifact.id}
      data-cover={cover ? 'true' : undefined}
    >
      {!cover && (
        <ResizeHandle
          edge="left"
          label="Resize artifact pane"
          testId="artifact-pane-resize-handle"
          width={shown}
          min={Math.min(ARTIFACT_PANE_MIN_WIDTH, limit)}
          max={limit}
          defaultWidth={ARTIFACT_PANE_WIDTH}
          clamp={clamp}
          dragging={dragging}
          onWidth={setWidth}
          onCommit={writeArtifactPaneWidth}
          onDraggingChange={setDragging}
          sx={{ left: -5 }}
        />
      )}
      <Stack direction="row" alignItems="center" spacing={0.5} sx={{ px: 1.5, pt: 1.5, pb: 1 }}>
        {cover && (
          <Tooltip size="sm" variant="soft" placement="bottom-start" title="Back to chat (Esc)">
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Back to chat"
              onClick={onClose}
              data-testid="artifact-pane-back-btn"
            >
              <ArrowLeftIcon />
            </IconButton>
          </Tooltip>
        )}
        <Box ref={titleRef} tabIndex={-1} sx={{ flex: 1, minWidth: 0, outline: 'none' }}>
          <Typography level="title-sm" noWrap title={artifact.title} data-testid="artifact-pane-title">
            {artifact.title}
          </Typography>
          <Typography level="body-xs" textColor="text.tertiary" noWrap data-testid="artifact-pane-subline">
            {artifactSubLine(artifact.type, version.number, count)}
          </Typography>
        </Box>
        {onOpenInBrowser && artifact.type === 'html' && (
          <Tooltip size="sm" variant="soft" placement="bottom-end" title="Open in browser">
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label="Open in browser"
              onClick={() => onOpenInBrowser(artifact)}
              data-testid="artifact-pane-open-browser-btn"
            >
              <GlobeIcon />
            </IconButton>
          </Tooltip>
        )}
        <Tooltip size="sm" variant="soft" placement="bottom-end" title={copied ? 'Copied' : 'Copy source'}>
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label={copied ? 'Copied' : 'Copy source'}
            onClick={() => {
              void navigator.clipboard?.writeText(artifact.content).then(
                () => setCopied(true),
                () => undefined
              );
            }}
            data-testid="artifact-pane-copy-btn"
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
          </IconButton>
        </Tooltip>
        <Tooltip size="sm" variant="soft" placement="bottom-end" title="Close (Esc)">
          <IconButton
            size="sm"
            variant="plain"
            color="neutral"
            aria-label="Close the artifact"
            onClick={onClose}
            data-testid="artifact-pane-close-btn"
          >
            <CloseIcon />
          </IconButton>
        </Tooltip>
      </Stack>

      <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1} sx={{ px: 1.5, pb: 1 }}>
        <ToggleButtonGroup
          size="sm"
          variant="outlined"
          color="neutral"
          value={view}
          onChange={(_event, value) => {
            if (!value) return;
            setCodeFor(value === 'code' ? entry.key : null);
            if (value === 'preview') setFailure(null);
          }}
          aria-label="View"
          data-testid="artifact-pane-view-toggle"
        >
          {canPreview ? (
            <Button value="preview" data-testid="artifact-pane-preview-btn">
              Preview
            </Button>
          ) : (
            <Tooltip size="sm" variant="soft" title="This type shows as source">
              <span>
                <Button value="preview" disabled data-testid="artifact-pane-preview-btn">
                  Preview
                </Button>
              </span>
            </Tooltip>
          )}
          <Button value="code" data-testid="artifact-pane-code-btn">
            Code
          </Button>
        </ToggleButtonGroup>
        {count > 1 && (
          <Dropdown open={menuOpen} onOpenChange={(_event, open) => setMenuOpen(open)}>
            <MenuButton
              size="sm"
              variant="plain"
              color="neutral"
              endDecorator={<CaretDownIcon />}
              aria-label={`Version: v${version.number} of ${count}`}
              data-testid="artifact-pane-version-btn"
            >
              v{version.number} of {count}
            </MenuButton>
            <Menu
              size="sm"
              placement="bottom-end"
              sx={{ minWidth: 200, zIndex: 'tooltip' }}
              data-testid="artifact-pane-version-menu"
            >
              <Typography
                component="li"
                role="presentation"
                level="body-xs"
                textColor="text.tertiary"
                sx={{ px: 1.5, py: 0.5 }}
              >
                Versions in this chat
              </Typography>
              {[...entry.versions].reverse().map(option => {
                const checked = option.artifact.id === artifact.id;
                const time = Date.parse(option.createdAt);
                return (
                  <MenuItem
                    key={option.artifact.id}
                    role="menuitemradio"
                    aria-checked={checked}
                    selected={checked}
                    onClick={() => onSelect(option.number === count ? null : option.artifact.id)}
                    data-testid="artifact-pane-version-item"
                  >
                    <Box sx={{ width: 16, display: 'flex' }}>{checked && <CheckIcon />}</Box>
                    <Typography level="body-sm" sx={{ flex: 1 }} data-testid="artifact-pane-version-label">
                      {option.number === count ? `v${option.number} \u00b7 latest` : `v${option.number}`}
                    </Typography>
                    {Number.isFinite(time) && (
                      <Typography level="body-xs" textColor="text.tertiary">
                        {versionTime(time)}
                      </Typography>
                    )}
                  </MenuItem>
                );
              })}
            </Menu>
          </Dropdown>
        )}
      </Stack>

      {!isLatest && (
        <Alert
          size="sm"
          color="warning"
          variant="soft"
          role="status"
          startDecorator={<ClockIcon />}
          endDecorator={
            <Link
              component="button"
              level="body-xs"
              onClick={() => {
                // The banner (and this link) unmounts, so keep focus in the pane for Esc.
                titleRef.current?.focus({ preventScroll: true });
                onSelect(null);
              }}
              sx={{ ml: 'auto', whiteSpace: 'nowrap' }}
              data-testid="artifact-pane-show-latest-btn"
            >
              Show latest
            </Link>
          }
          sx={{ mx: 1.5, mb: 1, alignItems: 'center', gap: 1 }}
          data-testid="artifact-pane-older-banner"
        >
          <Typography level="body-xs" textColor="inherit">
            Showing v{version.number}. A newer version is in this chat.
          </Typography>
        </Alert>
      )}

      {failureNote && (
        <Stack
          direction="row"
          spacing={0.75}
          role="alert"
          sx={{ mx: 1.5, mb: 1, color: 'warning.plainColor', '& svg': { flexShrink: 0, mt: '1px' } }}
          data-testid="artifact-pane-error"
        >
          <WarningIcon />
          <Typography level="body-xs" textColor="inherit" sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
            {failureNote}
          </Typography>
        </Stack>
      )}

      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          overflow: view === 'code' ? 'auto' : 'hidden',
          ...thinScrollbarSx,
          mx: 1.5,
          border: '1px solid',
          borderColor: 'divider',
          borderRadius: 'sm',
          bgcolor: 'background.surface',
        }}
        data-testid="artifact-pane-body"
      >
        {view === 'preview' ? (
          <ArtifactCard
            key={artifact.id}
            artifact={artifact}
            fill
            showFooter={false}
            showPublish={false}
            onFailureChange={onFailureChange}
          />
        ) : (
          <CodeBody text={artifact.content} language={artifactLanguage(artifact)} mode={mode} />
        )}
      </Box>

      {(artifact.save || share) && (
        <Stack
          direction="row"
          alignItems="center"
          spacing={1.25}
          sx={{ px: 1.5, pt: 1, pb: 1.5 }}
          data-testid="artifact-pane-footer"
        >
          <SaveStatus artifact={artifact} />
          {share && <ArtifactPublishControl artifact={artifact} />}
        </Stack>
      )}
    </Stack>
  );
}
