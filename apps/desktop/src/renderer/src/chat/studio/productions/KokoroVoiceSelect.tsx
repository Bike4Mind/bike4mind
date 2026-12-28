import Option from '@mui/joy/Option';
import Select from '@mui/joy/Select';
import { KOKORO_VOICES } from '@shared/kokoroVoices';

export function KokoroVoiceSelect({
  value,
  onChange,
  disabled,
  testId,
}: {
  value: string;
  onChange: (voice: string) => void;
  disabled: boolean;
  testId: string;
}) {
  return (
    <Select
      size="sm"
      value={value}
      disabled={disabled}
      onChange={(_event, next) => next && onChange(next)}
      sx={{ maxWidth: '16.25rem' }}
      slotProps={{ button: { 'data-testid': testId } }}
    >
      {KOKORO_VOICES.map(voice => (
        <Option key={voice.id} value={voice.id}>
          {voice.label}
        </Option>
      ))}
    </Select>
  );
}
