import { useCallback, useEffect, useRef, useState } from 'react';
import type { RealtimeVoiceOption } from './realtimeVoices';

export const optionKey = (id: string | null) => id ?? 'default';

/** Plays one voice's sample at a time; `playingKey` is the optionKey of the one playing. */
export function useVoiceSample(onSamplePlaying?: (playing: boolean) => void) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingKey, setPlayingKey] = useState<string | null>(null);

  const stop = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audioRef.current = null;
    audio.pause();
    setPlayingKey(null);
    onSamplePlaying?.(false);
  }, [onSamplePlaying]);

  const play = (voice: RealtimeVoiceOption) => {
    stop();
    if (!voice.sampleUrl) return;
    const audio = new Audio(voice.sampleUrl);
    const finish = () => {
      if (audioRef.current === audio) stop();
    };
    audio.addEventListener('ended', finish);
    audio.addEventListener('error', finish);
    audioRef.current = audio;
    setPlayingKey(optionKey(voice.id));
    onSamplePlaying?.(true);
    void audio.play().catch(finish);
  };

  useEffect(
    () => () => {
      audioRef.current?.pause();
    },
    []
  );

  return { playingKey, play, stop };
}
