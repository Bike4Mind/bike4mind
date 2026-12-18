import { useCallback, useEffect, useState } from 'react';
import Button from '@mui/joy/Button';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { LOCAL_IMAGE_ENDPOINT_MAX_LENGTH } from '@shared/localImageEndpoint';

export function localImageEndpointSummary(endpoint: string | null | undefined): string {
  if (endpoint === undefined) return 'Loading';
  return endpoint
    ? `Key frames from ${endpoint} when Direct runs images locally`
    : 'Not set: local key frames are rendered with HyperFrames';
}

/** Loaded from main, which owns and validates the value; `undefined` until it loads. */
export function useLocalImageEndpoint() {
  const [endpoint, setEndpoint] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void window.b4m.chat
      .getLocalImageEndpoint()
      .then(next => {
        if (live) setEndpoint(next);
      })
      .catch(err => {
        if (live) setError(`Could not load this setting. ${String(err)}`);
      });
    return () => {
      live = false;
    };
  }, []);
  const save = useCallback(async (next: string) => {
    setError(null);
    try {
      const result = await window.b4m.chat.setLocalImageEndpoint(next);
      setEndpoint(result.endpoint);
      if (result.error) setError(result.error);
    } catch (err) {
      setError(`Could not save this setting. ${String(err)}`);
    }
  }, []);
  return [endpoint, save, error] as const;
}

export function LocalImageEndpointSettings({
  endpoint,
  onSave,
  error,
}: {
  endpoint: string | null | undefined;
  onSave: (endpoint: string) => void;
  error: string | null;
}) {
  const [draft, setDraft] = useState('');
  useEffect(() => setDraft(endpoint ?? ''), [endpoint]);
  const loading = endpoint === undefined;
  // Main drops a trailing slash, so a draft differing only by one is the saved value.
  const changed = draft.trim().replace(/\/+$/, '') !== (endpoint ?? '');
  return (
    <Stack spacing={1}>
      <Stack direction="row" spacing={1}>
        <Input
          size="sm"
          value={draft}
          disabled={loading}
          placeholder="http://127.0.0.1:7860"
          onChange={event => setDraft(event.target.value.slice(0, LOCAL_IMAGE_ENDPOINT_MAX_LENGTH))}
          onKeyDown={event => {
            if (event.key === 'Enter' && changed) onSave(draft);
          }}
          sx={{ minWidth: 260 }}
          slotProps={{
            input: { 'aria-label': 'Local image server', 'data-testid': 'settings-local-image-endpoint-input' },
          }}
        />
        <Button
          size="sm"
          variant="soft"
          disabled={loading || !changed}
          onClick={() => onSave(draft)}
          data-testid="settings-local-image-endpoint-save-btn"
        >
          Save
        </Button>
      </Stack>
      {error && (
        <Typography level="body-xs" color="danger" role="alert" data-testid="settings-local-image-endpoint-error">
          {error}
        </Typography>
      )}
    </Stack>
  );
}
