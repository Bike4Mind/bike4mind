import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import { KOKORO_VOICES } from '@shared/kokoroVoices';

export function KokoroVoiceSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (voice: string) => void;
  disabled: boolean;
}) {
  return (
    <Select
      size="sm"
      value={value}
      disabled={disabled}
      onChange={(_event, next) => next && onChange(next)}
      sx={{ ml: 3.5, mt: 0.5, maxWidth: 260 }}
      slotProps={{
        button: {
          type: 'button',
          'data-agent-dialog-setup': '',
          'data-testid': 'studio-production-direct-voice-select',
        },
      }}
    >
      {KOKORO_VOICES.map(voice => (
        <Option key={voice.id} value={voice.id}>
          {voice.label}
        </Option>
      ))}
    </Select>
  );
}
