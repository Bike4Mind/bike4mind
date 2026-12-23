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
  return !!modelId && parseLocalModelId(modelId)?.runtimeId === LOCAL_OLLAMA_RUNTIME_ID;
}

export type LocalContextTarget = 'settings' | 'model' | null;

/** Where a model's context size is changed: its own Models-screen default wins over the Settings row. */
export function useLocalContextLink(modelId: string | null | undefined): LocalContextTarget {
  const ollama = isComputerOllamaModel(modelId);
  const [read, setRead] = useState<{ modelId: string; target: LocalContextTarget } | null>(null);

  useEffect(() => {
    if (!ollama || !modelId) return;
    const chat = window.b4m.chat;
    let latestRequest: AbortController | undefined;
    const refresh = async () => {
      latestRequest?.abort();
      const request = new AbortController();
      latestRequest = request;
      setRead(null);
      try {
        const settings = await chat.getModelSettings(modelId);
        if (!request.signal.aborted) setRead({ modelId, target: settings?.context ? 'model' : 'settings' });
      } catch (error) {
        if (!request.signal.aborted) console.warn('Could not read the local model context setting', error);
      }
    };
    const unsubscribe = chat.onModelsChanged(() => void refresh());
    void refresh();
    return () => {
      unsubscribe();
      latestRequest?.abort();
    };
  }, [ollama, modelId]);

  if (!ollama || !modelId) return null;
  return read?.modelId === modelId ? read.target : null;
}

export function ChangeContextSizeLink({ modelId }: { modelId: string | null | undefined }) {
  return <ContextSizeAction target={useLocalContextLink(modelId)} />;
}

export function ContextSizeAction({ target, tabIndex }: { target: LocalContextTarget; tabIndex?: number }) {
  if (target === 'model') {
    return (
      <Typography level="body-xs" data-testid="context-size-model-note">
        This model has its own context size, set on the Models screen
      </Typography>
    );
  }
  return target === 'settings' ? <SettingsButton tabIndex={tabIndex} /> : null;
}

export function useOpenLocalContextSettings() {
  const navigate = useNavigate();
  return () => void navigate({ to: '/settings', search: { section: 'models', setting: 'local-context' } });
}

function SettingsButton({ tabIndex }: { tabIndex?: number }) {
  const openSettings = useOpenLocalContextSettings();
  return (
    <Button
      size="sm"
      variant="plain"
      sx={{ alignSelf: 'flex-start', px: 0.5, minHeight: 0 }}
      tabIndex={tabIndex}
      onClick={openSettings}
      data-testid="context-size-link"
    >
      Change context size
    </Button>
  );
}
