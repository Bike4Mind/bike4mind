import React, { useMemo } from 'react';
import {
  Alert,
  Box,
  Button,
  FormControl,
  FormHelperText,
  FormLabel,
  IconButton,
  Input,
  Stack,
  Switch,
  Typography,
} from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import ArrowDownwardIcon from '@mui/icons-material/ArrowDownward';
import ArrowUpwardIcon from '@mui/icons-material/ArrowUpward';
import CloseIcon from '@mui/icons-material/Close';
import PlayArrowIcon from '@mui/icons-material/PlayArrowRounded';
import StopIcon from '@mui/icons-material/StopRounded';
import { useQuery } from '@tanstack/react-query';
import {
  DEFAULT_REALTIME_VOICE_HUE,
  DEFAULT_REALTIME_VOICES_SETTING,
  REALTIME_VOICE_SAMPLE_URL_HINT,
  REALTIME_VOICES_MAX,
  RealtimeVoicesSettingSchema,
  isAllowedRealtimeVoiceSampleUrl,
  type RealtimeVoiceEntry,
  type RealtimeVoiceOption,
  type RealtimeVoicesSetting,
} from '@bike4mind/common';
import type { RealtimeAgentVoicesResponse } from '@pages/api/admin/voice-realtime/agent-voices';
import { api } from '@client/app/contexts/ApiContext';
import { useAdminSettings } from '@client/app/contexts/AdminSettingsContext';
import { useUpdateSettings } from '@client/app/hooks/data/settings';
import { optionKey, useVoiceSample } from '@client/app/components/Session/RealtimeVoice/useVoiceSample';
import { SettingsDraftProvider, useRequiredSettingsDraft } from './SettingsDraftProvider';
import { AdminPageHeader, StatusChip } from './shared';
import { SettingsSection } from './shared/SettingsSection';

const TEST_ID = 'admin-realtime-voices';
const AGENT_VOICES_KEY = ['admin/voice-realtime/agent-voices'] as const;
const NEW_VOICE_HUE = 200;

type VoiceStatus = 'Offered' | 'Disabled' | 'Not on agent';
const STATUS_TONE = { Offered: 'good', Disabled: 'neutral', 'Not on agent': 'warn' } as const;

const AGENT_NOTICE: Record<NonNullable<RealtimeAgentVoicesResponse['error']> | 'no_override', string> = {
  not_configured:
    'Set the Realtime Voice Agent ID and the ElevenLabs server API key in Admin settings to check these voices against the call agent.',
  agent_unavailable:
    'The call agent could not be read, so users are offered the default voice only. Check the agent set in Realtime Voice Agent ID.',
  no_override:
    'The call agent does not allow a voice override, so users are offered the default voice only. Allow the voice override in the agent settings in ElevenLabs.',
};

/** Field errors keyed by their path in the setting, e.g. `voices.0.label`; the first message per field. */
function fieldErrors(value: RealtimeVoicesSetting): Map<string, string> {
  const errors = new Map<string, string>();
  const parsed = RealtimeVoicesSettingSchema.safeParse(value);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.join('.');
      if (!errors.has(path)) errors.set(path, issue.message);
    }
  }
  return errors;
}

function voiceStatus(voice: RealtimeVoiceEntry, agent: RealtimeAgentVoicesResponse | undefined): VoiceStatus | null {
  if (!voice.enabled) return 'Disabled';
  // Without a readable agent that takes a chosen voice, no voice is offered and the notice says why.
  if (!agent || agent.error || !agent.voiceOverride) return null;
  return agent.supported.some(supported => supported.label === voice.label) ? 'Offered' : 'Not on agent';
}

const rowKey = (voice: RealtimeVoiceEntry, index: number) => voice.id || `new-${index}`;

interface FieldProps {
  label: string;
  value: string;
  error?: string;
  helper?: string;
  testId: string;
  disabled: boolean;
  onChange: (value: string) => void;
  type?: 'text' | 'number';
  flex?: string;
}

const Field: React.FC<FieldProps> = ({ label, value, error, helper, testId, disabled, onChange, type, flex }) => (
  <FormControl error={!!error} size="sm" sx={{ flex: flex ?? '1 1 10rem', minWidth: 0 }}>
    <FormLabel>{label}</FormLabel>
    <Input
      size="sm"
      type={type}
      value={value}
      disabled={disabled}
      onChange={event => onChange(event.target.value)}
      slotProps={{ input: { 'data-testid': testId } }}
    />
    {(error || helper) && <FormHelperText>{error ?? helper}</FormHelperText>}
  </FormControl>
);

const SampleButton: React.FC<{
  voice: RealtimeVoiceOption;
  playingKey: string | null;
  testId: string;
  onPlay: (voice: RealtimeVoiceOption) => void;
  onStop: () => void;
}> = ({ voice, playingKey, testId, onPlay, onStop }) => {
  if (!voice.sampleUrl) return null;
  const playing = playingKey === optionKey(voice.id);
  return (
    <IconButton
      size="sm"
      variant="plain"
      aria-label={playing ? `Stop ${voice.name} sample` : `Play ${voice.name} sample`}
      disabled={!isAllowedRealtimeVoiceSampleUrl(voice.sampleUrl)}
      onClick={() => (playing ? onStop() : onPlay(voice))}
      data-testid={testId}
    >
      {playing ? <StopIcon /> : <PlayArrowIcon />}
    </IconButton>
  );
};

const RealtimeVoicesEditor: React.FC<{ baseline: RealtimeVoicesSetting; realtimeEnabled: boolean }> = ({
  baseline,
  realtimeEnabled,
}) => {
  const updateSettings = useUpdateSettings();
  const stagedDraft = useRequiredSettingsDraft('RealtimeVoicesSetting', 'voiceRealtimeVoices', baseline, {
    name: 'Live call voices',
    save: value => updateSettings.mutateAsync({ key: 'voiceRealtimeVoices', value }),
    blocked: value => (fieldErrors(value).size > 0 ? 'Fix the highlighted fields' : undefined),
  });
  const { value: draft, setValue: setDraft, pending } = stagedDraft;
  const errors = useMemo(() => fieldErrors(draft), [draft]);
  const { playingKey, play, stop } = useVoiceSample();

  const agentQuery = useQuery({
    queryKey: AGENT_VOICES_KEY,
    queryFn: async () => (await api.get<RealtimeAgentVoicesResponse>('/api/admin/voice-realtime/agent-voices')).data,
  });
  const agent = agentQuery.data;
  const notice = agentQuery.isError
    ? AGENT_NOTICE.agent_unavailable
    : agent?.error
      ? AGENT_NOTICE[agent.error]
      : agent && !agent.voiceOverride
        ? AGENT_NOTICE.no_override
        : null;
  const missing = (agent?.supported ?? []).filter(
    supported =>
      supported.label !== draft.defaultVoice.label && !draft.voices.some(voice => voice.label === supported.label)
  );
  const full = draft.voices.length >= REALTIME_VOICES_MAX;

  const setDefault = (patch: Partial<RealtimeVoicesSetting['defaultVoice']>) =>
    setDraft(prev => ({ ...prev, defaultVoice: withSample({ ...prev.defaultVoice, ...patch }) }));
  const setVoice = (index: number, patch: Partial<RealtimeVoiceEntry>) =>
    setDraft(prev => ({
      ...prev,
      voices: prev.voices.map((voice, i) => (i === index ? withSample({ ...voice, ...patch }) : voice)),
    }));
  const addVoice = (voice: RealtimeVoiceEntry) => setDraft(prev => ({ ...prev, voices: [...prev.voices, voice] }));
  const removeVoice = (index: number) =>
    setDraft(prev => ({ ...prev, voices: prev.voices.filter((_, i) => i !== index) }));
  const move = (index: number, delta: -1 | 1) =>
    setDraft(prev => {
      const voices = [...prev.voices];
      [voices[index], voices[index + delta]] = [voices[index + delta], voices[index]];
      return { ...prev, voices };
    });

  const defaultOption: RealtimeVoiceOption = {
    id: null,
    name: 'Default',
    hue: DEFAULT_REALTIME_VOICE_HUE,
    ...draft.defaultVoice,
  };

  return (
    <Stack data-testid={`${TEST_ID}-section`} sx={{ gap: 1.5 }}>
      <AdminPageHeader
        level="section"
        title="Live call voices"
        description="Voices users can pick on a live voice call. A voice is offered while it is enabled and the call agent lists its label."
        actions={
          <Button
            variant="outlined"
            color="neutral"
            startDecorator={<AddIcon />}
            disabled={pending || full}
            onClick={() =>
              addVoice({ id: '', name: '', label: '', description: '', hue: NEW_VOICE_HUE, enabled: true })
            }
            data-testid={`${TEST_ID}-add-btn`}
          >
            Add voice
          </Button>
        }
      />
      <SettingsSection sx={{ mb: 0 }}>
        <Stack sx={{ gap: 2 }}>
          {!realtimeEnabled && (
            <Alert color="neutral" data-testid={`${TEST_ID}-disabled-notice`}>
              Live voice calls are off. Turn on Enable Realtime Voice Calls in Admin settings to offer these voices.
            </Alert>
          )}
          {notice && (
            <Alert color="warning" data-testid={`${TEST_ID}-agent-notice`}>
              {notice}
            </Alert>
          )}
          {full && (
            <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
              The list holds at most {REALTIME_VOICES_MAX} voices.
            </Typography>
          )}

          <Box data-testid={`${TEST_ID}-row-default`}>
            <Stack direction="row" sx={{ alignItems: 'center', gap: 1, mb: 1 }}>
              <Typography level="title-sm" sx={{ flex: 1 }}>
                Default voice
              </Typography>
              <SampleButton
                voice={defaultOption}
                playingKey={playingKey}
                testId={`${TEST_ID}-row-default-sample-btn`}
                onPlay={play}
                onStop={stop}
              />
              <StatusChip tone="good" label="Offered" data-testid={`${TEST_ID}-row-default-status`} />
            </Stack>
            <Stack direction="row" sx={{ flexWrap: 'wrap', gap: 1.5 }}>
              <Field
                label="Label"
                value={draft.defaultVoice.label}
                error={errors.get('defaultVoice.label')}
                helper="The agent's own voice, as it is named among the agent's voices"
                testId={`${TEST_ID}-row-default-label`}
                disabled={pending}
                onChange={label => setDefault({ label })}
              />
              <Field
                label="Description"
                value={draft.defaultVoice.description}
                error={errors.get('defaultVoice.description')}
                testId={`${TEST_ID}-row-default-description`}
                disabled={pending}
                onChange={description => setDefault({ description })}
              />
              <Field
                label="Sample URL"
                value={draft.defaultVoice.sampleUrl ?? ''}
                error={errors.get('defaultVoice.sampleUrl')}
                helper={REALTIME_VOICE_SAMPLE_URL_HINT}
                testId={`${TEST_ID}-row-default-sample-url`}
                disabled={pending}
                onChange={sampleUrl => setDefault({ sampleUrl })}
                flex="2 1 20rem"
              />
            </Stack>
          </Box>

          {draft.voices.map((voice, index) => {
            const key = rowKey(voice, index);
            const status = voiceStatus(voice, agent);
            const path = (field: keyof RealtimeVoiceEntry) => errors.get(`voices.${index}.${field}`);
            const title = voice.name || 'New voice';
            return (
              <Box
                key={index}
                data-testid={`${TEST_ID}-row-${key}`}
                sx={{ borderTop: '1px solid', borderColor: 'admin.border', pt: 2 }}
              >
                <Stack direction="row" sx={{ alignItems: 'center', gap: 1, mb: 1 }}>
                  <Typography level="title-sm" sx={{ flex: 1, minWidth: 0 }}>
                    {title}
                  </Typography>
                  <SampleButton
                    voice={voice}
                    playingKey={playingKey}
                    testId={`${TEST_ID}-row-${key}-sample-btn`}
                    onPlay={play}
                    onStop={stop}
                  />
                  {status && (
                    <StatusChip
                      tone={STATUS_TONE[status]}
                      label={status}
                      data-testid={`${TEST_ID}-row-${key}-status`}
                    />
                  )}
                  <Switch
                    checked={voice.enabled}
                    disabled={pending}
                    onChange={event => setVoice(index, { enabled: event.target.checked })}
                    slotProps={{
                      input: { 'aria-label': `Offer ${title}`, 'data-testid': `${TEST_ID}-row-${key}-enabled-switch` },
                    }}
                  />
                  <IconButton
                    size="sm"
                    variant="plain"
                    aria-label={`Move ${title} up`}
                    disabled={pending || index === 0}
                    onClick={() => move(index, -1)}
                    data-testid={`${TEST_ID}-row-${key}-up-btn`}
                  >
                    <ArrowUpwardIcon />
                  </IconButton>
                  <IconButton
                    size="sm"
                    variant="plain"
                    aria-label={`Move ${title} down`}
                    disabled={pending || index === draft.voices.length - 1}
                    onClick={() => move(index, 1)}
                    data-testid={`${TEST_ID}-row-${key}-down-btn`}
                  >
                    <ArrowDownwardIcon />
                  </IconButton>
                  <IconButton
                    size="sm"
                    variant="plain"
                    aria-label={`Remove ${title}`}
                    disabled={pending}
                    onClick={() => removeVoice(index)}
                    data-testid={`${TEST_ID}-row-${key}-remove-btn`}
                  >
                    <CloseIcon />
                  </IconButton>
                </Stack>
                <Stack direction="row" sx={{ flexWrap: 'wrap', gap: 1.5 }}>
                  <Field
                    label="Name"
                    value={voice.name}
                    error={path('name')}
                    testId={`${TEST_ID}-row-${key}-name`}
                    disabled={pending}
                    onChange={name => setVoice(index, { name })}
                  />
                  <Field
                    label="Voice ID"
                    value={voice.id}
                    error={path('id')}
                    testId={`${TEST_ID}-row-${key}-id`}
                    disabled={pending}
                    onChange={id => setVoice(index, { id })}
                  />
                  <Field
                    label="Label"
                    value={voice.label}
                    error={path('label')}
                    helper="As named among the agent's voices"
                    testId={`${TEST_ID}-row-${key}-label`}
                    disabled={pending}
                    onChange={label => setVoice(index, { label })}
                  />
                  <Field
                    label="Hue"
                    type="number"
                    value={String(voice.hue)}
                    error={path('hue')}
                    testId={`${TEST_ID}-row-${key}-hue`}
                    disabled={pending}
                    onChange={hue => setVoice(index, { hue: Number(hue) || 0 })}
                    flex="0 1 6rem"
                  />
                  <Field
                    label="Description"
                    value={voice.description}
                    error={path('description')}
                    testId={`${TEST_ID}-row-${key}-description`}
                    disabled={pending}
                    onChange={description => setVoice(index, { description })}
                    flex="1 1 14rem"
                  />
                  <Field
                    label="Sample URL"
                    value={voice.sampleUrl ?? ''}
                    error={path('sampleUrl')}
                    helper={REALTIME_VOICE_SAMPLE_URL_HINT}
                    testId={`${TEST_ID}-row-${key}-sample-url`}
                    disabled={pending}
                    onChange={sampleUrl => setVoice(index, { sampleUrl })}
                    flex="2 1 20rem"
                  />
                </Stack>
              </Box>
            );
          })}
          {errors.get('voices') && (
            <Typography level="body-sm" color="danger">
              {errors.get('voices')}
            </Typography>
          )}

          {missing.length > 0 && (
            <Box sx={{ borderTop: '1px solid', borderColor: 'admin.border', pt: 2 }}>
              <Typography level="title-sm" sx={{ mb: 0.5 }}>
                On the agent, not offered
              </Typography>
              <Typography level="body-sm" sx={{ color: 'admin.inkMuted', mb: 1 }}>
                Voices the call agent can speak in that have no row here.
              </Typography>
              <Stack sx={{ gap: 0.5 }}>
                {missing.map(supported => (
                  <Stack key={supported.label} direction="row" sx={{ alignItems: 'center', gap: 1 }}>
                    <Typography level="body-sm" sx={{ flex: 1, minWidth: 0 }}>
                      {supported.label}
                      {supported.voiceId && (
                        <Typography component="span" sx={{ fontFamily: 'code', color: 'admin.inkMuted', ml: 1 }}>
                          {supported.voiceId}
                        </Typography>
                      )}
                    </Typography>
                    <Button
                      size="sm"
                      variant="plain"
                      color="neutral"
                      startDecorator={<AddIcon />}
                      disabled={pending || full}
                      onClick={() =>
                        addVoice({
                          id: supported.voiceId ?? '',
                          name: supported.label.slice(0, 40),
                          label: supported.label,
                          description: '',
                          hue: NEW_VOICE_HUE,
                          enabled: true,
                        })
                      }
                      data-testid={`${TEST_ID}-agent-missing-${supported.label}-add-btn`}
                    >
                      Add {supported.label}
                    </Button>
                  </Stack>
                ))}
              </Stack>
            </Box>
          )}

          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }}>
            The agent check is cached for up to 10 minutes, so a change to the agent in ElevenLabs can take that long to
            show here and on calls.
          </Typography>
        </Stack>
      </SettingsSection>
    </Stack>
  );
};

// A cleared sample field drops the key, so an unchanged list stays equal to what is stored.
function withSample<T extends { sampleUrl?: string }>(value: T): T {
  if (value.sampleUrl) return value;
  const rest = { ...value };
  delete rest.sampleUrl;
  return rest;
}

/**
 * Editor for the `voiceRealtimeVoices` setting, with its own SaveBar. Rendered in the Voice tab whatever
 * Voice v2's state: realtime calls do not use it.
 */
export const RealtimeVoicesSection: React.FC = () => {
  const { getSettingObject, getSettingBoolean } = useAdminSettings();
  const stored = getSettingObject<unknown>('voiceRealtimeVoices', DEFAULT_REALTIME_VOICES_SETTING);
  const baseline = useMemo(() => {
    const parsed = RealtimeVoicesSettingSchema.safeParse(stored);
    return parsed.success ? parsed.data : DEFAULT_REALTIME_VOICES_SETTING;
  }, [stored]);
  return (
    <SettingsDraftProvider>
      {/* Keyed on the stored value so a save, or another admin's change arriving on refetch, resets the draft. */}
      <RealtimeVoicesEditor
        key={JSON.stringify(baseline)}
        baseline={baseline}
        realtimeEnabled={getSettingBoolean('voiceRealtimeEnabled', false)}
      />
    </SettingsDraftProvider>
  );
};
