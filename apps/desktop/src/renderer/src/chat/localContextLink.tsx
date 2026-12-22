import { useEffect, useState } from 'react';
import Button from '@mui/joy/Button';
import Typography from '@mui/joy/Typography';
import { useNavigate } from '@tanstack/react-router';
import { LOCAL_OLLAMA_RUNTIME_ID } from '@bike4mind/local-models/model-settings';
import { parseLocalModelId } from '@shared/chat';

/**
 * Whether a model id runs on this computer's Ollama, the one runtime the Settings "Memory for local
 * models" row sizes. Saved servers (`srv-*` runtimes) route elsewhere; see main/modelServers/LocalModels.ts.
 */
export function isComputerOllamaModel(modelId: string | null | undefined): boolean {
  const runtimeId = modelId ? parseLocalModelId(modelId)?.runtimeId : undefined;
  return runtimeId === LOCAL_OLLAMA_RUNTIME_ID || !!runtimeId?.startsWith(`${LOCAL_OLLAMA_RUNTIME_ID}:`);
}

export type LocalContextTarget = 'settings' | 'model' | null;

/** Where a model's context size is changed: its own Models-screen default wins over the Settings row. */
export function useLocalContextLink(modelId: string | null | undefined): LocalContextTarget {
  const ollama = isComputerOllamaModel(modelId);
  const [read, setRead] = useState<{ modelId: string; target: LocalContextTarget } | null>(null);

  useEffect(() => {
    if (!ollama || !modelId) return;
    let live = true;
    const settle = (target: LocalContextTarget) => {
      if (live) setRead({ modelId, target });
    };
    Promise.resolve()
      .then(() => window.b4m.chat.getModelSettings(modelId))
      .then(
        settings => settle(settings?.context ? 'model' : 'settings'),
        () => settle('settings')
      );
    return () => {
      live = false;
    };
  }, [ollama, modelId]);

  if (!ollama || !modelId) return null;
  return read?.modelId === modelId ? read.target : null;
}

export function ChangeContextSizeLink({ modelId }: { modelId: string | null | undefined }) {
  const target = useLocalContextLink(modelId);
  if (target === 'model') {
    return (
      <Typography level="body-xs" data-testid="context-size-model-note">
        This model has its own context size, set on the Models screen
      </Typography>
    );
  }
  return target === 'settings' ? <SettingsButton /> : null;
}

function SettingsButton() {
  const navigate = useNavigate();
  return (
    <Button
      size="sm"
      variant="plain"
      sx={{ alignSelf: 'flex-start', px: 0.5, minHeight: 0 }}
      onClick={() => void navigate({ to: '/settings', search: { section: 'models', setting: 'local-context' } })}
      data-testid="context-size-link"
    >
      Change context size
    </Button>
  );
}
