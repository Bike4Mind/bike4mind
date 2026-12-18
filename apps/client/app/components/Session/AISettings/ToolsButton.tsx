import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { scrollbarStyles } from '@client/app/utils/scrollbarStyles';
import { Box, Dropdown, Menu, MenuButton, Modal, ModalDialog, Tooltip, Typography } from '@mui/joy';
import HandymanIcon from '@mui/icons-material/HandymanOutlined';
import { B4MLLMTools } from '@bike4mind/common';
import ToolsSection from './ToolsSection';
import ToolIndicators, { hasToolIndicators } from '../../common/ToolIndicators';
import ActiveDot from '../../common/ActiveDot';
import { useModelInfo } from '@client/app/hooks/data/useModelInfo';
import { toolbarIconSx } from '@client/app/components/Session/toolbarIconSx';
import { useAdvancedAISettings } from './useAdvancedAISettingsStore';
import { coachCover } from '@client/app/components/tutorial/coachCover';

const fixedHeight = {
  height: '32px !important',
  minHeight: '32px !important',
  maxHeight: '32px !important',
};

interface ToolsButtonProps {
  isMobile: boolean;
  isTablet: boolean;
  tools: B4MLLMTools[];
  toolMode: string;
  model: string;
  onRollDice: () => void;
  activePrimaryTools: string[];
  isThinkingActive: boolean;
  otherActiveToolsCount: number;
  enabledMcpServers: string[] | null;
  availableMcpServers: string[];
  setTools: (tools: B4MLLMTools[]) => void;
  /** The current session's `disabledTools`, hidden from the panel. */
  disabledTools?: readonly string[];
  /** A square icon button, no label or indicators - the composer is too narrow (useComposerCompact). */
  iconOnly?: boolean;
}

const ToolsButton: FC<ToolsButtonProps> = ({
  isMobile,
  isTablet,
  tools,
  toolMode,
  model,
  onRollDice,
  activePrimaryTools,
  isThinkingActive,
  otherActiveToolsCount,
  enabledMcpServers,
  availableMcpServers,
  setTools,
  disabledTools,
  iconOnly = false,
}) => {
  const [open, setOpen] = useState(false);
  const mobileOpen = useAdvancedAISettings(s => s.toolsDropdownOpen);
  const setMobileOpen = useAdvancedAISettings(s => s.setToolsDropdownOpen);
  const [isDeepResearchModalOpen, setIsDeepResearchModalOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // Mobile: show a bottom fade while there's more to scroll, so it's obvious the
  // panel scrolls (custom scrollbars are unreliable on touch). Hidden at the end.
  const mobileScrollRef = useRef<HTMLDivElement>(null);
  const [showBottomFade, setShowBottomFade] = useState(false);
  const updateBottomFade = useCallback(() => {
    const el = mobileScrollRef.current;
    if (!el) return;
    const scrollable = el.scrollHeight > el.clientHeight;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
    setShowBottomFade(scrollable && !atBottom);
  }, []);
  useEffect(() => {
    if (mobileOpen) updateBottomFade();
  }, [mobileOpen, updateBottomFade]);
  const { data: modelInfoRepo } = useModelInfo();
  const modelSupportsTools = useMemo(() => {
    const info = modelInfoRepo?.find(m => m.id === model);
    // Fail open only while the catalog has not resolved the model yet, so nothing flickers on
    // first paint. Once it has, an absent flag means no tool support - the catalog omits
    // supportsTools entirely on every image model rather than setting it false, and a blanket
    // `?? true` read those as tool-capable. Falsy-checked here to match ToolsSection and
    // ImageGenerationModelSelectionModal.
    return info ? !!info.supportsTools : true;
  }, [model, modelInfoRepo]);

  // Fast mode and a model without tool support send nothing, so nothing reads as active (see the
  // indicators below).
  const toolsLive = toolMode !== 'fast' && modelSupportsTools;
  // Mirrors ToolIndicators: the "+N" badge is its last item whenever it renders.
  const showsCountBadge = !iconOnly && toolsLive && otherActiveToolsCount > 0;
  // A square button has no room for the indicators, so a dot says something is on.
  const showsActiveDot =
    toolsLive &&
    hasToolIndicators({
      activePrimaryTools,
      isThinkingActive,
      otherActiveToolsCount,
      enabledMcpServers,
      availableMcpServers,
    });
  const labelHidden = isTablet || iconOnly;
  const baseLabel = toolMode === 'smart' ? 'Tools' : 'Fast Tools';
  const hiddenLabel = iconOnly
    ? showsActiveDot
      ? 'Tools, some on'
      : 'Tools'
    : showsCountBadge
      ? `${baseLabel}, ${otherActiveToolsCount} more on`
      : showsActiveDot
        ? `${baseLabel}, some on`
        : baseLabel;

  const toolsSectionProps = {
    tools,
    setTools,
    model,
    onRollDice,
    columns: 1 as const,
    onModalOpenChange: setIsDeepResearchModalOpen,
    onClose: () => (isMobile ? setMobileOpen(false) : setOpen(false)),
    // Only the padding differs from the default now; the surface colour and the absence of a
    // hover state both come from ToolContainer.
    toolContainerSx: { padding: '12px' },
    // 500px of panel leaves the description a narrow column beside the toggle, where it wraps
    // to four lines. The settings dialog has the width for the side-by-side layout.
    stackedHeader: true,
    disabledTools,
  };

  // Phones have no button in the row: the plus menu opens this panel (AttachFileButton).
  if (isMobile) {
    return (
      // Marked so a tutorial's coach card steps aside while the panel is open, rather than sitting over its rows.
      <Modal
        open={mobileOpen}
        onClose={() => !isDeepResearchModalOpen && setMobileOpen(false)}
        {...coachCover(mobileOpen)}
      >
        <ModalDialog
          sx={{
            p: 0,
            width: '90dvw',
            height: '90dvh',
            border: 'none',
            backgroundColor: 'background.body',
            overflow: 'hidden',
            position: 'relative',
          }}
        >
          <Box
            ref={mobileScrollRef}
            onScroll={updateBottomFade}
            sx={{ height: '100%', overflow: 'auto', p: 1, ...scrollbarStyles }}
          >
            <ToolsSection {...toolsSectionProps} />
          </Box>
          {/* Scroll affordance: fades content at the bottom edge while more is below. */}
          <Box
            sx={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: 0,
              height: '48px',
              pointerEvents: 'none',
              opacity: showBottomFade ? 1 : 0,
              transition: 'opacity 0.2s',
              background: theme => `linear-gradient(to bottom, transparent, ${theme.vars.palette.background.body})`,
            }}
          />
        </ModalDialog>
      </Modal>
    );
  }

  return (
    <Dropdown
      open={open}
      onOpenChange={(_, isOpen) => {
        if (!isOpen && isDeepResearchModalOpen) return;
        setOpen(isOpen);
        if (isOpen) {
          setTimeout(() => menuRef.current?.focus(), 100);
        }
      }}
    >
      <Tooltip title={labelHidden ? hiddenLabel : ''} placement="top">
        <MenuButton
          data-testid="session-tools-dropdown-toggle"
          variant="outlined"
          aria-label={labelHidden ? hiddenLabel : undefined}
          sx={{
            display: 'flex',
            position: 'relative',
            borderRadius: '6px',
            // globals.css sets `min-width: 0` everywhere; without this the label squeezes under the indicators
            // instead of the row overflowing into icons (useOverflowCompact). Same as InspectableSettingsButton.
            flexShrink: 0,
            ...fixedHeight,
            px: 1,
            ...(iconOnly && { px: 0, width: '32px', minWidth: '32px' }),
            // When the count badge ends the button, give it the same 6px to the edge as above and
            // below it (5px padding + the 1px border).
            ...(showsCountBadge && { pr: '5px' }),
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <HandymanIcon
                sx={[{ width: '16px', height: '16px' }, toolbarIconSx('var(--joy-palette-text-primary)')]}
              />
              {!isTablet && !iconOnly && (
                <Typography
                  level="body-sm"
                  sx={{
                    color: 'text.primary',
                    fontWeight: '400',
                    fontSize: '13px',
                  }}
                >
                  {toolMode === 'smart' ? 'Tools' : 'Fast Tools'}
                </Typography>
              )}
            </Box>
            {/* Nothing is actually active in either of two cases, so hide all indicators (tool
              icons, count, and thinking): Fast mode sends no tools, and a model that cannot run
              them has its selection stripped at dispatch (resolveTools in useLLMSettingsAssembly).
              Selections persist either way and reappear on a Smart, tool-capable model. */}
            {!iconOnly && toolsLive && (
              <ToolIndicators
                activePrimaryTools={activePrimaryTools}
                isThinkingActive={isThinkingActive}
                otherActiveToolsCount={otherActiveToolsCount}
                enabledMcpServers={enabledMcpServers}
                availableMcpServers={availableMcpServers}
              />
            )}
          </Box>
          {iconOnly && showsActiveDot && <ActiveDot />}
        </MenuButton>
      </Tooltip>

      <Menu
        ref={menuRef}
        placement="top"
        autoFocus
        sx={{
          zIndex: 1400,
          ...(modelSupportsTools
            ? { minWidth: '500px', maxWidth: '500px', p: '8px' }
            : { minWidth: 'auto', maxWidth: 'auto', p: '16px' }),
          backgroundColor: theme => theme.palette.background.body,
          border: theme => `1px solid ${theme.vars.palette.neutral.outlinedBorder}`,
          maxHeight: '550px',
          overflow: 'auto',
          boxShadow: 'none',
          ...scrollbarStyles,
        }}
      >
        <Box>
          <ToolsSection {...toolsSectionProps} />
        </Box>
      </Menu>
    </Dropdown>
  );
};

export default ToolsButton;
