import { useEffect, useState } from 'react';
import Button from '@mui/joy/Button';
import Stack from '@mui/joy/Stack';
import Switch from '@mui/joy/Switch';
import Typography from '@mui/joy/Typography';
import { hostClient } from '../host/HostClient';
import { hostChat } from '../host/hostChat';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import { LOCAL_HISTORY_CHANGED, type MessageSearchState } from './localHistory';

export function LocalHistorySettings() {
  const [messageSearch, setMessageSearch] = useState<MessageSearchState | null>(null);
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [status, setStatus] = useState<{ error: boolean; text: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    hostChat.messageSearch().then(
      next => !cancelled && setMessageSearch(next),
      () => undefined
    );
    const unsubscribe = hostClient.onNotification('history/messageSearchChanged', (params, hostId) => {
      if (hostId === LOCAL_HOST_ID) setMessageSearch(params.state);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
  const toggle = async (enabled: boolean) => {
    setSaving(true);
    setStatus(null);
    try {
      setMessageSearch(await hostChat.setMessageSearch({ enabled }));
    } catch (error) {
      setStatus({
        error: true,
        text: `Could not change message search. ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setSaving(false);
    }
  };
  const clear = async () => {
    setClearing(true);
    setStatus(null);
    try {
      await hostChat.clearHistory();
      window.dispatchEvent(new Event(LOCAL_HISTORY_CHANGED));
      setStatus({ error: false, text: 'Local search history cleared.' });
    } catch (error) {
      setStatus({
        error: true,
        text: `Could not clear local history. ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setClearing(false);
    }
  };
  return (
    <Stack spacing={1}>
      <Switch
        checked={messageSearch?.enabled ?? false}
        disabled={!messageSearch || saving}
        onChange={event => void toggle(event.target.checked)}
        slotProps={{ input: { 'aria-label': 'Search message text' } }}
        data-testid="settings-message-search-switch"
      />
      <Button
        size="sm"
        variant="outlined"
        color="danger"
        loading={clearing}
        onClick={() => void clear()}
        data-testid="settings-clear-history-btn"
      >
        Clear local history
      </Button>
      {status && (
        <Typography level="body-xs" role={status.error ? 'alert' : 'status'} data-testid="settings-history-status">
          {status.text}
        </Typography>
      )}
    </Stack>
  );
}
