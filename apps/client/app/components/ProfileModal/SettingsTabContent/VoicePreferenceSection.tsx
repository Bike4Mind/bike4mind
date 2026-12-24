import { useUser } from '@client/app/contexts/UserContext';
import { api } from '@client/app/contexts/ApiContext';
import { isAxiosError } from 'axios';
import {
  Box,
  Grid,
  Typography,
  Select,
  Option,
  CircularProgress,
  Button,
  IconButton,
  Input,
  Textarea,
  FormControl,
  FormLabel,
  FormHelperText,
} from '@mui/joy';
import { useEffect, useRef, useState, type SyntheticEvent } from 'react';
import { toast } from 'sonner';
import SectionContainer from '@client/app/components/ProfileModal/SectionContainer';
import { cardSurfaceSx } from '@client/app/components/ProfileModal/settingsStyles';
import GraphicEqIcon from '@mui/icons-material/GraphicEq';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import StopIcon from '@mui/icons-material/Stop';
import { AVAILABLE_TTS_VOICES, type TtsBase64Response } from '@bike4mind/common';
import { toPlayableAudio } from '@client/app/utils/generatedAudio';
import { useGetSettingsValue } from '@client/app/hooks/data/settings';
import { resolveSavedVoiceId } from '@client/app/components/Session/RealtimeVoice/realtimeVoices';
import { cleanSpokenName } from '@client/app/components/Session/RealtimeVoice/callIntro';
import { useRealtimeVoiceStore } from '@client/app/components/Session/RealtimeVoice/useRealtimeVoice';
import { useRealtimeVoices } from '@client/app/components/Session/RealtimeVoice/useRealtimeVoices';
import { optionKey, useVoiceSample } from '@client/app/components/Session/RealtimeVoice/useVoiceSample';

const NO_SAMPLE_HINT = 'No sample for this voice. Start a call to hear it.';
const ASSISTANT_NAME_MAX_LENGTH = 40;

const DEFAULT_SAMPLE_TEXT = "Hello! This is how my voice sounds. I'm ready to help you with anything you need.";

const VoicePreferenceSection = () => {
  const { currentUser, setCurrentUser } = useUser();
  const [isLoading, setIsLoading] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [isSavingRealtime, setIsSavingRealtime] = useState(false);
  const [isSavingName, setIsSavingName] = useState(false);
  const [assistantNameDraft, setAssistantNameDraft] = useState(currentUser?.assistantName ?? '');
  const draftRef = useRef(assistantNameDraft);
  const savingNameRef = useRef(false);
  const latestUserRef = useRef({ currentUser, setCurrentUser });
  // A sample must not play into the mic of a call that is up.
  const setSamplePlaying = useRealtimeVoiceStore(s => s.setSamplePlaying);
  const { playingKey: playingSampleKey, play: playSample, stop: stopSample } = useVoiceSample(setSamplePlaying);
  const realtimeEnabled = !!useGetSettingsValue('voiceRealtimeEnabled');
  const realtimeVoices = useRealtimeVoices();
  const [sampleText, setSampleText] = useState(DEFAULT_SAMPLE_TEXT);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
      }
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
      }
    };
  }, []);

  const handleVoiceChange = async (_: SyntheticEvent | null, newValue: string | null) => {
    if (!currentUser || newValue === undefined) return;

    setIsLoading(true);
    try {
      const response = await api.put(`/api/users/${currentUser.id}/update`, {
        preferredVoice: newValue,
      });

      setCurrentUser(response.data);

      if (newValue) {
        toast.success(`Voice preference updated to ${AVAILABLE_TTS_VOICES.find(v => v.value === newValue)?.label}`);
      } else {
        toast.success('Voice preference cleared (will use system default)');
      }
    } catch (error) {
      console.error('Failed to update voice preference:', error);
      toast.error('Failed to update voice preference');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRealtimeVoiceChange = async (_: SyntheticEvent | null, newValue: string | null) => {
    if (!currentUser || newValue === null) return;

    stopSample();
    setIsSavingRealtime(true);
    try {
      const response = await api.put(`/api/users/${currentUser.id}/update`, {
        preferredRealtimeVoice: newValue || null,
      });

      setCurrentUser(response.data);

      const voice = realtimeVoices.find(option => option.id === (newValue || null));
      if (newValue) {
        toast.success(`Live call voice updated to ${voice?.name}`);
      } else {
        toast.success('Live call voice cleared (will use the default voice)');
      }
    } catch (error) {
      console.error('Failed to update live call voice:', error);
      toast.error('Failed to update live call voice');
    } finally {
      setIsSavingRealtime(false);
    }
  };

  const updateAssistantNameDraft = (value: string) => {
    draftRef.current = value;
    setAssistantNameDraft(value);
  };

  const handleAssistantNameCommit = async () => {
    if (!currentUser) return;

    // The saved name is what a call will use, so it is cleaned the same way.
    const next = cleanSpokenName(assistantNameDraft);
    updateAssistantNameDraft(next ?? '');
    if (next === (currentUser.assistantName ?? null)) return;

    setIsSavingName(true);
    savingNameRef.current = true;
    try {
      const response = await api.put(`/api/users/${currentUser.id}/update`, { assistantName: next });

      setCurrentUser(response.data);
      toast.success(next ? `Assistant name updated to ${next}` : 'Assistant name cleared');
    } catch (error) {
      console.error('Failed to update assistant name:', error);
      toast.error('Failed to update assistant name');
    } finally {
      setIsSavingName(false);
      savingNameRef.current = false;
    }
  };

  const handleTestVoice = async () => {
    if (!sampleText.trim()) {
      toast.error('Please enter some text to test the voice');
      return;
    }

    const voiceToTest = selectedVoice || 'alloy';

    setIsTesting(true);

    try {
      // Stop any currently playing audio and release its blob URL
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
      }
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }

      // Call the TTS API; it approximates the real-time voice for testing.
      // preview keeps the throwaway audition out of the user's Files.
      const response = await api.post<TtsBase64Response>(
        '/api/ai/tts',
        {
          text: sampleText,
          provider: 'openai',
          voice: voiceToTest,
          preview: true,
          encoding: 'base64',
        },
        {
          timeout: 30000,
          validateStatus: status => status === 200,
          skipAuthRefresh: true, // Prevent infinite retry loop on 401 (missing OpenAI key)
        }
      );

      // /api/ai/tts stands in another provider when OpenAI is unavailable, but a
      // different vendor's voice is no audition of the selected OpenAI one.
      if (response.data.fallbackFrom) {
        setIsTesting(false);
        toast.error('OpenAI is unavailable, so this voice cannot be previewed. Please contact your administrator.');
        return;
      }

      const { url: audioUrl, isObjectUrl } = toPlayableAudio(response.data);
      const releaseAudioUrl = () => {
        if (!isObjectUrl) return;
        URL.revokeObjectURL(audioUrl);
        audioUrlRef.current = null;
      };
      if (isObjectUrl) audioUrlRef.current = audioUrl;
      const audio = new Audio(audioUrl);
      audioRef.current = audio;

      audio.onended = () => {
        setIsTesting(false);
        releaseAudioUrl();
      };

      audio.onerror = event => {
        console.error('Audio playback error:', event);
        console.error('Audio element state:', {
          error: audio.error,
          readyState: audio.readyState,
          networkState: audio.networkState,
        });
        setIsTesting(false);
        releaseAudioUrl();

        const errorCode = audio.error?.code;
        if (errorCode === 1) {
          toast.error('Audio loading was aborted');
        } else if (errorCode === 2) {
          toast.error('Network error while loading audio');
        } else if (errorCode === 3) {
          toast.error('Audio format not supported by browser');
        } else if (errorCode === 4) {
          toast.error('Audio source not available');
        } else {
          toast.error('Failed to play voice sample');
        }
      };

      try {
        await audio.play();
      } catch (playError) {
        console.error('Audio play() failed:', playError);
        setIsTesting(false);
        releaseAudioUrl();

        // Handle autoplay restrictions (audio.play() rejects with a DOMException)
        const errorName = playError instanceof DOMException ? playError.name : '';
        if (errorName === 'NotAllowedError') {
          toast.error('Browser blocked audio playback. Please interact with the page first.');
        } else if (errorName === 'NotSupportedError') {
          toast.error('Audio format not supported by your browser');
        } else {
          // DOMException doesn't extend Error in most browsers, so check both to
          // recover the clean `.message` rather than falling back to String().
          const message =
            playError instanceof DOMException || playError instanceof Error ? playError.message : String(playError);
          toast.error(`Playback failed: ${message}`);
        }
        // Don't re-throw - we've already handled the error
        return;
      }
    } catch (error) {
      console.error('Voice test failed:', error);

      if (!isAxiosError(error)) {
        // Non-Axios failure (unexpected)
        toast.error('Voice test failed. Please try again.');
        setIsTesting(false);
        return;
      }

      if (error.code === 'ECONNABORTED' || error.code === 'ERR_CANCELED') {
        toast.error('Request timed out. Please try again.');
      } else if (error.response) {
        // HTTP error response
        const status = error.response.status;

        const data: unknown = error.response.data;
        const errorBody = (data && typeof data === 'object' ? data : {}) as { error?: string; errorCode?: string };
        const errorMessage = errorBody.error || 'Unknown error';

        if (errorBody.errorCode === 'insufficient_credits') {
          toast.error('You do not have enough credits to test this voice.');
        } else if (errorBody.errorCode === 'provider_rejected') {
          toast.error('The OpenAI API key was rejected. Please contact your administrator.');
        } else if (status === 401) {
          // provider_not_configured, or any other auth failure
          toast.error('OpenAI API key not configured. Please contact your administrator.');
        } else if (status === 429) {
          toast.error('Rate limit exceeded. Please try again later.');
        } else if (status === 400) {
          toast.error('Invalid request. Please check your input.');
        } else {
          toast.error(`Error: ${errorMessage}`);
        }
      } else if (error.request) {
        // Request made but no response received
        toast.error('No response from server. Please check your connection.');
      } else {
        toast.error('Voice test failed. Please try again.');
      }

      setIsTesting(false);
    }
  };

  const handleStopTest = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    setIsTesting(false);
  };

  const selectedVoice = currentUser?.preferredVoice || '';
  const selectedVoiceInfo = AVAILABLE_TTS_VOICES.find(voice => voice.value === selectedVoice);
  const savedRealtimeVoiceId = resolveSavedVoiceId(currentUser?.preferredRealtimeVoice, realtimeVoices);
  const selectedRealtimeVoice = savedRealtimeVoiceId ?? '';
  const selectedRealtimeOption = realtimeVoices.find(voice => voice.id === savedRealtimeVoiceId) ?? realtimeVoices[0];
  const sampleUrl = selectedRealtimeOption.sampleUrl;
  const isSamplePlaying = playingSampleKey === optionKey(selectedRealtimeOption.id);

  useEffect(() => {
    stopSample();
  }, [selectedRealtimeVoice, stopSample]);

  useEffect(() => {
    const saved = currentUser?.assistantName ?? '';
    draftRef.current = saved;
    setAssistantNameDraft(saved);
  }, [currentUser?.assistantName]);

  useEffect(() => {
    latestUserRef.current = { currentUser, setCurrentUser };
  });

  // Closing the modal does not blur the input, so an edit still in the field is saved here.
  useEffect(
    () => () => {
      if (savingNameRef.current) return;
      const { currentUser: user, setCurrentUser: updateUser } = latestUserRef.current;
      const next = cleanSpokenName(draftRef.current);
      if (!user || next === (user.assistantName ?? null)) return;
      api
        .put(`/api/users/${user.id}/update`, { assistantName: next })
        .then(response => updateUser(response.data))
        .catch(error => console.error('Failed to update assistant name:', error));
    },
    []
  );

  return (
    <SectionContainer title="Voice Preferences" subtitle="Customize your preferred voice for voice sessions">
      <Grid container spacing={2}>
        <Grid xs={12} md={8}>
          <Box
            sx={theme => ({
              ...cardSurfaceSx(theme),
              display: 'flex',
              alignItems: 'flex-start',
              gap: '16px',
              height: '100%',
            })}
          >
            <GraphicEqIcon sx={{ fontSize: '24px', color: 'primary.500', mt: 0.5 }} />

            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography level="title-md" sx={{ fontSize: '16px', fontWeight: 500, mb: 1 }}>
                Assistant Voice
              </Typography>

              <Typography level="body-sm" sx={{ mb: 2, color: 'text.secondary' }}>
                Choose your preferred voice for voice sessions. This will be used instead of the system default. Note:
                You&apos;ll need to start a new voice session for the change to take effect.
              </Typography>

              <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 2, mb: 2 }}>
                <Select
                  value={selectedVoice}
                  onChange={handleVoiceChange}
                  slotProps={{ button: { 'aria-label': 'Assistant Voice' } }}
                  placeholder="Use system default"
                  disabled={isLoading}
                  size="md"
                  sx={{ minWidth: '200px', flex: { xs: '1 1 100%', sm: '0 1 auto' } }}
                  startDecorator={isLoading && <CircularProgress size="sm" />}
                >
                  <Option value="">Use system default</Option>
                  {AVAILABLE_TTS_VOICES.map(voice => (
                    <Option key={voice.value} value={voice.value}>
                      {voice.label}
                    </Option>
                  ))}
                </Select>

                <Button
                  data-testid="voice-test-btn"
                  size="md"
                  variant="outlined"
                  color="primary"
                  startDecorator={isTesting ? <StopIcon /> : <PlayArrowIcon />}
                  onClick={isTesting ? handleStopTest : handleTestVoice}
                  loading={isTesting}
                  disabled={isLoading}
                  sx={{ minWidth: '120px', flexShrink: 0 }}
                >
                  {isTesting ? 'Stop Test' : 'Test Voice'}
                </Button>
              </Box>

              {/* Voice Sample Text Area */}
              <Box sx={{ mb: 2 }}>
                <Typography level="body-sm" sx={{ mb: 1, fontWeight: 500 }}>
                  Test Text
                </Typography>
                <Textarea
                  value={sampleText}
                  onChange={e => setSampleText(e.target.value)}
                  placeholder="Enter text to test how the voice sounds..."
                  minRows={2}
                  maxRows={4}
                  size="sm"
                  disabled={isLoading || isTesting}
                  sx={{
                    fontSize: '14px',
                    '&:focus-within': {
                      borderColor: 'primary.500',
                    },
                  }}
                />
                <Typography level="body-xs" sx={{ mt: 0.5, color: 'text.tertiary' }}>
                  Type or paste text to hear how it sounds in the selected voice
                </Typography>
              </Box>

              {selectedVoiceInfo && (
                <Typography
                  level="body-sm"
                  sx={{
                    color: 'text.secondary',
                    fontStyle: 'italic',
                    backgroundColor: 'background.level1',
                    p: 1.5,
                    borderRadius: 'sm',
                  }}
                >
                  <strong>{selectedVoiceInfo.label}:</strong> {selectedVoiceInfo.description}
                </Typography>
              )}

              <Typography
                level="body-xs"
                sx={{
                  color: 'text.tertiary',
                  mt: 1,
                  p: 1,
                  backgroundColor: 'background.level1',
                  borderRadius: 'sm',
                  border: '1px solid',
                  borderColor: 'divider',
                }}
              >
                <strong>Note:</strong> Voice testing uses the TTS API with the same voice models as the real-time API.
                The voices are identical, though real-time sessions may have slight variations in responsiveness and
                natural cadence.
              </Typography>

              {!selectedVoice && (
                <Typography
                  level="body-sm"
                  sx={{
                    color: 'text.secondary',
                    fontStyle: 'italic',
                    backgroundColor: 'background.level1',
                    p: 1.5,
                    borderRadius: 'sm',
                  }}
                >
                  Using system default voice settings from admin configuration
                </Typography>
              )}
            </Box>
          </Box>
        </Grid>

        {realtimeEnabled && (
          <>
            <Grid xs={12} md={8}>
              <Box sx={theme => cardSurfaceSx(theme)}>
                <FormControl>
                  <FormLabel sx={{ fontSize: '16px', fontWeight: 500 }}>Live call voice</FormLabel>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <Select
                      data-testid="voice-realtime-select"
                      value={selectedRealtimeVoice}
                      onChange={handleRealtimeVoiceChange}
                      disabled={isSavingRealtime}
                      size="md"
                      sx={{ minWidth: '200px', maxWidth: { sm: '300px' } }}
                      startDecorator={isSavingRealtime && <CircularProgress size="sm" />}
                    >
                      {realtimeVoices.map(voice => (
                        <Option
                          key={voice.id ?? 'default'}
                          value={voice.id ?? ''}
                          data-testid={`voice-realtime-option-${voice.id ?? 'default'}`}
                        >
                          {voice.id === null ? `Default (${voice.label})` : voice.name}
                        </Option>
                      ))}
                    </Select>
                    <span title={sampleUrl ? undefined : NO_SAMPLE_HINT}>
                      <IconButton
                        data-testid="voice-realtime-sample-btn"
                        aria-label={isSamplePlaying ? 'Stop sample' : 'Play sample'}
                        size="md"
                        variant="outlined"
                        color="primary"
                        disabled={!sampleUrl}
                        onClick={() => (isSamplePlaying ? stopSample() : playSample(selectedRealtimeOption))}
                      >
                        {isSamplePlaying ? <StopIcon /> : <PlayArrowIcon />}
                      </IconButton>
                    </span>
                  </Box>
                  <FormHelperText>
                    Used when you start a live voice call. You can also change it during a call.
                  </FormHelperText>
                </FormControl>
              </Box>
            </Grid>

            <Grid xs={12} md={8}>
              <Box sx={theme => cardSurfaceSx(theme)}>
                <FormControl>
                  <FormLabel sx={{ fontSize: '16px', fontWeight: 500 }}>Assistant name</FormLabel>
                  <Input
                    data-testid="voice-assistant-name-input"
                    value={assistantNameDraft}
                    onChange={event => updateAssistantNameDraft(event.target.value)}
                    onBlur={handleAssistantNameCommit}
                    // Not disabled, which would drop focus; readOnly keeps a save response from replacing new typing.
                    readOnly={isSavingName}
                    slotProps={{
                      input: {
                        maxLength: ASSISTANT_NAME_MAX_LENGTH,
                        // Blur does the save, so Enter and clicking away cannot both send it.
                        onKeyDown: event => {
                          if (event.key === 'Enter') event.currentTarget.blur();
                        },
                      },
                    }}
                    size="md"
                    sx={{ minWidth: '200px', maxWidth: { sm: '300px' } }}
                    endDecorator={isSavingName && <CircularProgress size="sm" />}
                  />
                  <FormHelperText>What you call the assistant on a live call. Leave empty for none.</FormHelperText>
                </FormControl>
              </Box>
            </Grid>
          </>
        )}
      </Grid>
    </SectionContainer>
  );
};

export default VoicePreferenceSection;
