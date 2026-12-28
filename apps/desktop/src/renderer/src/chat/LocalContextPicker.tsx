import { useState } from 'react';
import Dropdown from '@mui/joy/Dropdown';
import Menu from '@mui/joy/Menu';
import MenuButton from '@mui/joy/MenuButton';
import MenuItem from '@mui/joy/MenuItem';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  AUTO_LOCAL_CONTEXT,
  LOCAL_CONTEXT_SIZES,
  contextSizeLabel,
  type LocalContextSetting,
} from '@shared/localContextSetting';
import { localContextFitNote, useLocalContextSetting } from './LocalContextSettings';
import { isComputerOllamaModel, useLocalContextLink } from './localContextLink';
import { ChangedKnob, knobButtonProps } from './tuneChip';

function shortLabel(setting: LocalContextSetting): string {
  return setting.mode === 'auto' ? 'Auto' : contextSizeLabel(setting.tokens).replace(/ tokens$/, '');
}

/**
 * The Settings "Memory for local models" row as a tune-tray knob, so a slow local model can be
 * fixed from the composer. Shown only for this computer's Ollama models, the one runtime that
 * setting sizes (see localContextLink). `compact` hides it at Auto, the default.
 */
export function LocalContextPicker({
  modelId,
  compact = false,
}: {
  modelId: string | null | undefined;
  compact?: boolean;
}) {
  // The inner component owns the IPC reads, so a cloud model never makes them.
  if (!isComputerOllamaModel(modelId)) return null;
  return <ComputerContextPicker modelId={modelId} compact={compact} />;
}

function ComputerContextPicker({ modelId, compact }: { modelId: string | null | undefined; compact: boolean }) {
  const target = useLocalContextLink(modelId);
  const [includeFit, setIncludeFit] = useState(false);
  const [setting, save, error, fit, saving] = useLocalContextSetting({ includeFit });
  if (target === null) return null;

  if (target === 'model') {
    if (compact) return null;
    return (
      <Typography
        level="body-xs"
        textColor="text.tertiary"
        noWrap
        sx={{ px: 1 }}
        data-testid="local-context-picker-model-note"
      >
        Context: set on the Models screen
      </Typography>
    );
  }

  const errorNotice = error && (
    <Typography level="body-xs" color="danger" role="alert" data-testid="local-context-picker-error">
      {error}
    </Typography>
  );
  if (!setting) return compact ? null : errorNotice;
  if (compact && setting.mode === 'auto') return errorNotice;

  const chosen = setting.mode === 'auto' ? null : setting.tokens;
  const picker = (
    <Dropdown
      onOpenChange={(_event, open) => {
        if (open) setIncludeFit(true);
      }}
    >
      <MenuButton {...knobButtonProps(compact)} slotProps={{ root: { 'data-testid': 'local-context-picker-btn' } }}>
        <Typography level="body-xs" noWrap textColor="inherit">
          Context: {shortLabel(setting)}
        </Typography>
      </MenuButton>
      <Menu size="sm" placement="top-start" sx={{ minWidth: 280 }} data-testid="local-context-picker-menu">
        <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1.5, py: 0.75, maxWidth: 320 }}>
          A larger context lets the model read more of the conversation and uses more memory. A model stays within its
          trained limit.
        </Typography>
        <MenuItem
          role="menuitemradio"
          aria-checked={chosen === null}
          selected={chosen === null}
          disabled={saving}
          onClick={() => void save(AUTO_LOCAL_CONTEXT)}
          data-testid="local-context-picker-option-auto"
        >
          <Stack sx={{ minWidth: 0 }}>
            <Typography level="body-sm" noWrap>
              {chosen === null ? '\u2022 ' : ''}Auto (fits this computer)
            </Typography>
          </Stack>
        </MenuItem>
        {LOCAL_CONTEXT_SIZES.map(tokens => {
          const note = localContextFitNote(fit, tokens);
          return (
            <MenuItem
              key={tokens}
              role="menuitemradio"
              aria-checked={chosen === tokens}
              selected={chosen === tokens}
              disabled={saving}
              onClick={() => void save({ mode: 'fixed', tokens })}
              data-testid={`local-context-picker-option-${tokens}`}
            >
              <Stack sx={{ minWidth: 0 }}>
                <Typography level="body-sm" noWrap>
                  {chosen === tokens ? '\u2022 ' : ''}
                  {contextSizeLabel(tokens)}
                </Typography>
                {note && (
                  <Typography level="body-xs" color="warning" noWrap>
                    {note}
                  </Typography>
                )}
              </Stack>
            </MenuItem>
          );
        })}
        <Typography level="body-xs" textColor="text.tertiary" sx={{ px: 1.5, py: 0.75 }}>
          Sets the default for Ollama models on this computer. A model reloads on its next message.
        </Typography>
      </Menu>
    </Dropdown>
  );
  return (
    <>
      {compact ? (
        <ChangedKnob
          resetLabel="Reset context to Auto"
          onReset={() => void save(AUTO_LOCAL_CONTEXT)}
          disabled={saving}
          testId="local-context-picker-reset-btn"
        >
          {picker}
        </ChangedKnob>
      ) : (
        picker
      )}
      {errorNotice}
    </>
  );
}
