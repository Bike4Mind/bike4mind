import { FC, useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  DialogContent,
  FormControl,
  FormHelperText,
  FormLabel,
  IconButton,
  Input,
  MenuItem,
  Option,
  Select,
  Stack,
  Switch,
  Textarea,
  Tooltip,
  Typography,
} from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import PlayArrowIcon from '@mui/icons-material/PlayArrowRounded';
import StopIcon from '@mui/icons-material/StopRounded';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';
import type { IAgent } from '@bike4mind/common';
import { useElevenLabsVoices } from '@client/app/hooks/data/elevenLabsVoices';
import { downloadData } from '@client/app/utils/download';
import {
  AdminDialog,
  AdminPageHeader,
  DataTable,
  EmptyState,
  ErrorState,
  LoadingState,
  type DataColumn,
} from './shared';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import { RowActionsMenu } from './shared/RowActionsMenu';
import { RealtimeVoicesSection } from './RealtimeVoicesSetting';

interface VoiceAgentsListResponse {
  agents: IAgent[];
}

type TurnEagerness = 'patient' | 'normal' | 'eager';

interface FormState {
  name: string;
  description: string;
  voiceId: string;
  systemPrompt: string;
  firstMessage: string;
  turnEagerness: TurnEagerness;
  turnTimeoutSeconds: number;
}

const DEFAULT_FIRST_MESSAGE = 'Hello! How can I help you today?';

// Voice users frequently pause mid-thought, so default to the least eager
// turn-taking; admins can dial it up per agent. Mirrors createElevenLabsAgent.
const DEFAULT_TURN_EAGERNESS: TurnEagerness = 'patient';
const DEFAULT_TURN_TIMEOUT_SECONDS = 10;

const TURN_EAGERNESS_OPTIONS: { value: TurnEagerness; label: string }[] = [
  { value: 'patient', label: 'Patient — waits longest (best for users who pause)' },
  { value: 'normal', label: 'Normal — balanced (ElevenLabs default)' },
  { value: 'eager', label: 'Eager — responds soonest (may cut users off)' },
];

// Joy's Select onChange yields `string | null`; narrow it to a real option
// instead of asserting the type, falling back to the default for anything else.
const isTurnEagerness = (v: unknown): v is TurnEagerness => TURN_EAGERNESS_OPTIONS.some(o => o.value === v);

// Prefilled into the system prompt when creating a new voice agent. Tuned for
// voice: concise and conversational.
const DEFAULT_SYSTEM_PROMPT = `You are a helpful AI assistant engaged in a voice conversation.
Be conversational, friendly, and concise in your responses.
When the user asks about previous discussions, refer back to the conversation context naturally.
Keep responses brief and suitable for voice - avoid long lists or complex formatting.
When you get a tool result back, summarize it conversationally for voice.`;

const EMPTY_FORM: FormState = {
  name: '',
  description: '',
  voiceId: '',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  firstMessage: DEFAULT_FIRST_MESSAGE,
  turnEagerness: DEFAULT_TURN_EAGERNESS,
  turnTimeoutSeconds: DEFAULT_TURN_TIMEOUT_SECONDS,
};

const ADMIN_VOICE_AGENTS_KEY = ['admin/voice-agents'] as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function errDetail(e: any): string {
  return e?.response?.data?.detail ?? e?.response?.data?.error ?? (e instanceof Error ? e.message : String(e));
}

const VoiceSettingsTab: FC = () => {
  const queryClient = useQueryClient();
  const {
    data: agentsData,
    isLoading,
    isError,
    isFetching,
    refetch,
  } = useQuery({
    queryKey: ADMIN_VOICE_AGENTS_KEY,
    queryFn: async (): Promise<IAgent[]> => {
      const res = await api.get<VoiceAgentsListResponse>('/api/admin/voice-agents');
      return res.data.agents;
    },
  });

  const {
    data: voices = [],
    isLoading: voicesLoading,
    isError: voicesError,
    isFetching: voicesFetching,
    refetch: refetchVoices,
  } = useElevenLabsVoices({ admin: true });

  // null = closed; '' = creating; <id> = editing that agent.
  const [editorId, setEditorId] = useState<string | null>(null);
  const isEditing = Boolean(editorId);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);

  // Voice preview playback. ElevenLabs returns a short sample clip per voice
  // (`previewUrl`); we play one at a time and track which is sounding so the
  // dropdown can show a stop affordance.
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);

  const stopPreview = () => {
    previewAudioRef.current?.pause();
    previewAudioRef.current = null;
    setPreviewingVoiceId(null);
  };

  const togglePreview = (voiceId: string, url?: string) => {
    if (!url) return;
    // Clicking the playing voice again stops it.
    if (previewingVoiceId === voiceId) {
      stopPreview();
      return;
    }
    stopPreview();
    const audio = new Audio(url);
    previewAudioRef.current = audio;
    setPreviewingVoiceId(voiceId);
    audio.onended = () => setPreviewingVoiceId(null);
    audio.onerror = () => {
      setPreviewingVoiceId(null);
      toast.error('Could not play voice preview');
    };
    void audio.play().catch(() => setPreviewingVoiceId(null));
  };

  // Stop any preview when the component unmounts.
  useEffect(() => stopPreview, []);

  const closeEditor = () => {
    stopPreview();
    setEditorId(null);
    setForm(EMPTY_FORM);
  };

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setEditorId('');
  };

  // Downloads the live ElevenLabs agent configuration (the full
  // conversation_config ElevenLabs stores), not our thin B4M mirror. The server
  // fetches it from ElevenLabs by elevenLabsAgentId on demand.
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const downloadConfig = async (agent: IAgent) => {
    setDownloadingId(agent.id);
    try {
      const res = await api.get<{ config: unknown }>(`/api/admin/voice-agents/${agent.id}`);
      const slug =
        agent.name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || agent.id;
      downloadData(JSON.stringify(res.data.config, null, 2), `voice-agent-${slug}.json`, 'application/json');
      toast.success('ElevenLabs agent config downloaded');
    } catch (e) {
      toast.error(`Failed to download config: ${errDetail(e)}`);
    } finally {
      setDownloadingId(null);
    }
  };

  const openEdit = (agent: IAgent) => {
    setForm({
      name: agent.name,
      description: agent.description ?? '',
      voiceId: agent.elevenLabsVoiceId ?? '',
      systemPrompt: agent.systemPrompt ?? '',
      firstMessage: agent.firstMessage ?? DEFAULT_FIRST_MESSAGE,
      turnEagerness: agent.turnEagerness ?? DEFAULT_TURN_EAGERNESS,
      turnTimeoutSeconds: agent.turnTimeoutSeconds ?? DEFAULT_TURN_TIMEOUT_SECONDS,
    });
    setEditorId(agent.id);
  };

  const saveMutation = useMutation({
    mutationFn: async (state: FormState) => {
      if (isEditing && editorId) {
        const res = await api.patch(`/api/admin/voice-agents/${editorId}`, state);
        return res.data;
      }
      const res = await api.post('/api/admin/voice-agents', state);
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ADMIN_VOICE_AGENTS_KEY });
      toast.success(isEditing ? 'Voice agent updated' : 'Voice agent created');
      closeEditor();
    },
    onError: (e: unknown) => toast.error(`Failed to save: ${errDetail(e)}`),
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await api.delete(`/api/admin/voice-agents/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ADMIN_VOICE_AGENTS_KEY });
      toast.success('Voice agent deleted');
    },
    onError: () => toast.error('Failed to delete voice agent'),
  });

  const defaultMutation = useMutation({
    mutationFn: async ({ id, isDefault }: { id: string; isDefault: boolean }) => {
      await api.patch(`/api/admin/voice-agents/${id}`, { isDefault });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ADMIN_VOICE_AGENTS_KEY });
    },
    onError: () => toast.error('Failed to update default voice agent'),
  });

  const canSubmit = form.name.trim() && form.voiceId && form.systemPrompt.trim();
  const [deleting, setDeleting] = useState<IAgent | null>(null);

  const columns: DataColumn<IAgent>[] = [
    {
      id: 'name',
      label: 'Agent',
      sortValue: agent => agent.name,
      render: agent => (
        <Box sx={{ minWidth: 0 }}>
          <Typography level="body-md" sx={{ color: 'admin.ink', fontWeight: 500 }}>
            {agent.name}
          </Typography>
          {agent.description && (
            <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
              {agent.description}
            </Typography>
          )}
        </Box>
      ),
    },
    {
      id: 'elevenLabsAgentId',
      label: 'ElevenLabs agent ID',
      width: '16rem',
      render: agent =>
        agent.elevenLabsAgentId ? (
          <Typography
            component="span"
            sx={{ fontFamily: 'code', fontSize: 12, color: 'admin.inkMuted', overflowWrap: 'anywhere' }}
          >
            {agent.elevenLabsAgentId}
          </Typography>
        ) : undefined,
    },
    {
      id: 'default',
      label: 'Default',
      width: '7rem',
      render: agent => (
        <Tooltip title="Default voice assistant for users with no personal selection">
          <Switch
            checked={Boolean(agent.isDefaultVoiceAgent)}
            disabled={defaultMutation.isPending}
            onChange={e => defaultMutation.mutate({ id: agent.id, isDefault: e.target.checked })}
            slotProps={{ input: { 'aria-label': `Make ${agent.name} the default voice agent` } }}
            data-testid={`voice-settings-default-${agent.id}`}
          />
        </Tooltip>
      ),
    },
  ];

  return (
    <Stack sx={{ gap: ADMIN_REGION_GAP }} data-testid="admin-voice-settings-tab">
      <AdminPageHeader
        title="Voice"
        count={agentsData?.length}
        description="ElevenLabs voice agents offered to every user on the Agents page."
        actions={
          agentsData && agentsData.length > 0 ? (
            <Button startDecorator={<AddIcon />} onClick={openCreate} data-testid="voice-settings-create-btn">
              New voice agent
            </Button>
          ) : undefined
        }
      />

      {isLoading ? (
        <LoadingState label="Loading voice agents" />
      ) : isError ? (
        <ErrorState message="Voice agents could not be loaded." onRetry={() => void refetch()} retrying={isFetching} />
      ) : !agentsData || agentsData.length === 0 ? (
        <EmptyState
          title="No voice agents yet"
          description="Create one to offer it to users on the Agents page."
          action={
            <Button startDecorator={<AddIcon />} onClick={openCreate} data-testid="voice-settings-create-btn">
              New voice agent
            </Button>
          }
        />
      ) : (
        <Box data-testid="voice-settings-list">
          <DataTable
            rows={agentsData}
            columns={columns}
            getRowId={agent => agent.id}
            label="Voice agents"
            onRetry={() => void refetch()}
            onRowActivate={openEdit}
            rowTestId={agent => `voice-settings-row-${agent.id}`}
            rowActions={agent => (
              <RowActionsMenu
                testId={`voice-settings-row-actions-${agent.id}`}
                ariaLabel={`Actions for ${agent.name}`}
                loading={downloadingId === agent.id}
              >
                <MenuItem
                  disabled={downloadingId === agent.id}
                  onClick={() => downloadConfig(agent)}
                  data-testid={`voice-settings-download-${agent.id}`}
                >
                  Download ElevenLabs config
                </MenuItem>
                <MenuItem onClick={() => openEdit(agent)} data-testid={`voice-settings-edit-${agent.id}`}>
                  Edit voice agent
                </MenuItem>
                <MenuItem
                  color="danger"
                  disabled={deleteMutation.isPending}
                  onClick={() => setDeleting(agent)}
                  data-testid={`voice-settings-delete-${agent.id}`}
                >
                  Delete voice agent
                </MenuItem>
              </RowActionsMenu>
            )}
            pagination={false}
            minWidth="44rem"
            maxHeight="none"
          />
        </Box>
      )}

      {/* Outside the agent states above: realtime calls work without Voice v2 or any agent listed here. */}
      <RealtimeVoicesSection />

      {deleting && (
        <AdminDialog
          title="Delete voice agent"
          role="alertdialog"
          onClose={() => setDeleting(null)}
          data-testid="voice-settings-delete-dialog"
        >
          <DialogContent>
            <Typography>
              {deleting.name} is removed here and in ElevenLabs, and users can no longer pick it. This cannot be undone.
            </Typography>
          </DialogContent>
          <Stack direction="row" sx={{ gap: 1, justifyContent: 'flex-end' }}>
            <Button
              variant="plain"
              color="neutral"
              onClick={() => setDeleting(null)}
              data-testid="voice-settings-delete-cancel-btn"
            >
              Cancel
            </Button>
            <Button
              color="danger"
              loading={deleteMutation.isPending}
              onClick={() => deleteMutation.mutate(deleting.id, { onSuccess: () => setDeleting(null) })}
              data-testid="voice-settings-delete-confirm-btn"
            >
              Delete voice agent
            </Button>
          </Stack>
        </AdminDialog>
      )}

      {editorId !== null && (
        <AdminDialog
          title={isEditing ? 'Edit voice agent' : 'New voice agent'}
          onClose={closeEditor}
          width={520}
          data-testid="voice-settings-editor-modal"
        >
          <DialogContent>
            <Stack spacing={2}>
              <FormControl required>
                <FormLabel>Name</FormLabel>
                <Input
                  value={form.name}
                  onChange={e => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. British Concierge"
                  data-testid="voice-settings-form-name"
                />
              </FormControl>
              <FormControl>
                <FormLabel>Description</FormLabel>
                <Input
                  value={form.description}
                  onChange={e => setForm({ ...form, description: e.target.value })}
                  placeholder="Optional, shown on the user-facing card"
                />
              </FormControl>
              <FormControl>
                <FormLabel>First message</FormLabel>
                <Input
                  value={form.firstMessage}
                  onChange={e => setForm({ ...form, firstMessage: e.target.value })}
                  placeholder="Spoken greeting the agent opens with"
                  data-testid="voice-settings-form-first-message"
                />
              </FormControl>
              <FormControl required error={voicesError && voices.length === 0}>
                <FormLabel>Voice</FormLabel>
                <Select
                  value={form.voiceId || null}
                  onChange={(_, v) => setForm({ ...form, voiceId: v ?? '' })}
                  placeholder={voicesLoading ? 'Loading ElevenLabs voices...' : 'Pick a voice'}
                  data-testid="voice-settings-form-voice"
                >
                  {voices.map(v => (
                    <Option key={v.id} value={v.id}>
                      <Box
                        sx={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 1,
                          width: '100%',
                        }}
                      >
                        <span>
                          {v.name}
                          {v.labels.accent ? ` - ${v.labels.accent}` : ''}
                        </span>
                        {v.previewUrl && (
                          <IconButton
                            size="sm"
                            variant="plain"
                            color="neutral"
                            aria-label={
                              previewingVoiceId === v.id ? `Stop ${v.name} preview` : `Play ${v.name} preview`
                            }
                            // Stop the click/mousedown from selecting (and closing) the option.
                            onMouseDown={e => e.stopPropagation()}
                            onClick={e => {
                              e.stopPropagation();
                              e.preventDefault();
                              togglePreview(v.id, v.previewUrl);
                            }}
                            data-testid={`voice-settings-preview-${v.id}`}
                          >
                            {previewingVoiceId === v.id ? (
                              <StopIcon fontSize="small" />
                            ) : (
                              <PlayArrowIcon fontSize="small" />
                            )}
                          </IconButton>
                        )}
                      </Box>
                    </Option>
                  ))}
                </Select>
                {voicesError && (
                  <>
                    <FormHelperText role="alert">ElevenLabs voices could not be loaded.</FormHelperText>
                    <Button
                      variant="plain"
                      size="sm"
                      sx={{ alignSelf: 'flex-start' }}
                      loading={voicesFetching}
                      onClick={() => void refetchVoices()}
                      data-testid="voice-settings-retry-voices-btn"
                    >
                      Retry loading voices
                    </Button>
                  </>
                )}
              </FormControl>
              <FormControl required>
                <FormLabel>System prompt</FormLabel>
                <Textarea
                  value={form.systemPrompt}
                  onChange={e => setForm({ ...form, systemPrompt: e.target.value })}
                  minRows={4}
                  maxRows={12}
                  placeholder="You are a helpful assistant..."
                  data-testid="voice-settings-form-prompt"
                  slotProps={{ textarea: { style: { overflow: 'auto' } } }}
                />
              </FormControl>
              <FormControl>
                <FormLabel>Turn eagerness</FormLabel>
                <Select
                  value={form.turnEagerness}
                  onChange={(_, v) =>
                    setForm({ ...form, turnEagerness: isTurnEagerness(v) ? v : DEFAULT_TURN_EAGERNESS })
                  }
                  data-testid="voice-settings-form-turn-eagerness"
                >
                  {TURN_EAGERNESS_OPTIONS.map(o => (
                    <Option key={o.value} value={o.value}>
                      {o.label}
                    </Option>
                  ))}
                </Select>
                <FormHelperText>
                  How readily the agent responds when the user pauses. Lower it if turns get cut off mid-sentence.
                </FormHelperText>
              </FormControl>
              <FormControl>
                <FormLabel>Turn timeout (seconds)</FormLabel>
                <Input
                  type="number"
                  value={form.turnTimeoutSeconds}
                  onChange={e => {
                    const n = Number(e.target.value);
                    setForm({
                      ...form,
                      turnTimeoutSeconds: Number.isFinite(n)
                        ? Math.min(30, Math.max(1, Math.round(n)))
                        : form.turnTimeoutSeconds,
                    });
                  }}
                  slotProps={{ input: { min: 1, max: 30 } }}
                  data-testid="voice-settings-form-turn-timeout"
                />
                <FormHelperText>Seconds of silence before the agent re-engages (1 to 30).</FormHelperText>
              </FormControl>
            </Stack>
          </DialogContent>
          <Stack direction="row" sx={{ gap: 1, justifyContent: 'flex-end' }}>
            <Button variant="plain" color="neutral" onClick={closeEditor} data-testid="voice-settings-form-cancel-btn">
              Cancel
            </Button>
            <Button
              disabled={!canSubmit || saveMutation.isPending}
              loading={saveMutation.isPending}
              onClick={() => saveMutation.mutate(form)}
              data-testid="voice-settings-form-submit"
            >
              {isEditing ? 'Save changes' : 'Create voice agent'}
            </Button>
          </Stack>
        </AdminDialog>
      )}
    </Stack>
  );
};

export default VoiceSettingsTab;
