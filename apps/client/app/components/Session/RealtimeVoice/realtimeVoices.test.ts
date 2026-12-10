import { describe, it, expect, beforeEach } from 'vitest';
import { REALTIME_VOICES, getPreferredVoiceId, useRealtimeVoicePreference } from './realtimeVoices';

describe('realtime voices', () => {
  beforeEach(() => useRealtimeVoicePreference.setState({ voiceId: null }));

  it("offers the agent's own voice first and gives every other voice an id and a sample", () => {
    const [own, ...rest] = REALTIME_VOICES;
    expect(own.id).toBeNull();
    expect(rest.length).toBeGreaterThan(0);
    rest.forEach(voice => {
      expect(voice.id).toBeTruthy();
      expect(voice.sampleUrl).toContain(voice.id);
    });
    expect(new Set(REALTIME_VOICES.map(voice => voice.id)).size).toBe(REALTIME_VOICES.length);
  });

  it("prefers the agent's own voice until one is chosen", () => {
    expect(getPreferredVoiceId()).toBeNull();
  });

  it('returns the chosen voice and remembers it', () => {
    const chosen = REALTIME_VOICES[1].id;
    useRealtimeVoicePreference.getState().setVoiceId(chosen);

    expect(getPreferredVoiceId()).toBe(chosen);
    expect(localStorage.getItem('realtime-voice-preference')).toContain(String(chosen));
  });

  it("falls back to the agent's own voice when the chosen one is no longer offered", () => {
    useRealtimeVoicePreference.getState().setVoiceId('removed-voice');
    expect(getPreferredVoiceId()).toBeNull();
  });
});
