import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_REALTIME_VOICES,
  canSwitchMidCall,
  getPreferredVoiceId,
  getRealtimeVoices,
  missesVoice,
  resolveSavedVoiceId,
  stripVoiceTags,
  useOfferedRealtimeVoices,
  useRealtimeVoicePreference,
  voiceSwitchNote,
  type RealtimeVoiceOption,
} from './realtimeVoices';

describe('realtime voices', () => {
  beforeEach(() => {
    useRealtimeVoicePreference.setState({ voiceId: null });
    useOfferedRealtimeVoices.setState({ voices: DEFAULT_REALTIME_VOICES });
  });

  it("offers the agent's own voice first and gives every other voice an id and a sample", () => {
    const [own, ...rest] = DEFAULT_REALTIME_VOICES;
    expect(own.id).toBeNull();
    expect(rest.length).toBeGreaterThan(0);
    rest.forEach(voice => {
      expect(voice.id).toBeTruthy();
      expect(voice.sampleUrl).toContain(voice.id);
    });
    expect(new Set(DEFAULT_REALTIME_VOICES.map(voice => voice.id)).size).toBe(DEFAULT_REALTIME_VOICES.length);
  });

  it("prefers the agent's own voice until one is chosen", () => {
    expect(getPreferredVoiceId()).toBeNull();
  });

  it('returns the chosen voice, and keeps it out of storage since the saved voice lives on the user', () => {
    const chosen = DEFAULT_REALTIME_VOICES[1].id;
    useRealtimeVoicePreference.getState().setVoiceId(chosen);

    expect(getPreferredVoiceId()).toBe(chosen);
    expect(localStorage.getItem('realtime-voice-preference')).toBeNull();
  });

  it("falls back to the agent's own voice when the chosen one is no longer offered", () => {
    useRealtimeVoicePreference.getState().setVoiceId('removed-voice');
    expect(getPreferredVoiceId()).toBeNull();
  });

  describe('a saved voice', () => {
    it('is kept while it is on the list', () => {
      const sarah = DEFAULT_REALTIME_VOICES[1].id;
      expect(resolveSavedVoiceId(sarah)).toBe(sarah);
    });

    it.each([null, undefined, '', 'removed-voice'])("falls back to the agent's own voice for %j", saved => {
      expect(resolveSavedVoiceId(saved)).toBeNull();
    });
  });

  it('gives every voice its own label', () => {
    const labels = DEFAULT_REALTIME_VOICES.map(voice => voice.label);
    labels.forEach(label => expect(label).toMatch(/^[A-Za-z]+$/));
    expect(new Set(labels).size).toBe(labels.length);
  });

  describe('moving a live call', () => {
    const [own, sarah] = DEFAULT_REALTIME_VOICES;

    it('can always return to the voice the call started with', () => {
      expect(canSwitchMidCall(sarah.id, sarah.id, [])).toBe(true);
      expect(canSwitchMidCall(null, null, [])).toBe(true);
    });

    it('can move to another voice only when the agent lists its label', () => {
      expect(canSwitchMidCall(sarah.id, null, [sarah.label])).toBe(true);
      expect(canSwitchMidCall(sarah.id, null, ['Someone'])).toBe(false);
      expect(canSwitchMidCall(null, sarah.id, [own.label])).toBe(true);
      expect(canSwitchMidCall('gone-voice', null, [sarah.label])).toBe(false);
    });

    it('asks for the new voice by its tag, and for no tags when going back to the start voice', () => {
      expect(voiceSwitchNote(sarah, null)).toContain(`<${sarah.label}></${sarah.label}>`);
      const toDefault = voiceSwitchNote(DEFAULT_REALTIME_VOICES[0], sarah.id);
      expect(toDefault).toContain(`<${DEFAULT_REALTIME_VOICES[0].label}></${DEFAULT_REALTIME_VOICES[0].label}>`);
      expect(toDefault).toContain('untagged speech plays in a different voice');
      expect(voiceSwitchNote(sarah, sarah.id)).toContain('no voice tags');
    });

    it('strips the voice tags from what the agent said, and nothing else', () => {
      expect(stripVoiceTags(`<${sarah.label}>Hi, <b>you</b>.</${sarah.label}>`)).toBe('Hi, <b>you</b>.');
      expect(stripVoiceTags(` plain `)).toBe('plain');
    });

    it('tells a reply in the chosen voice from one that missed it', () => {
      const tagged = `<${sarah.label}>Hi.</${sarah.label}>`;
      expect(missesVoice(tagged, sarah.id, null)).toBe(false);
      expect(missesVoice('Hi.', sarah.id, null)).toBe(true);
      expect(missesVoice('Hi.', null, null)).toBe(false);
      expect(missesVoice(tagged, null, null)).toBe(true);
    });
  });

  describe('the list an admin set', () => {
    const own = DEFAULT_REALTIME_VOICES[0];
    const nova: RealtimeVoiceOption = { id: 'nova-id', name: 'Nova', label: 'Nova', description: 'Calm', hue: 300 };
    const dotted: RealtimeVoiceOption = { id: 'dot-id', name: 'Dot', label: 'Mr. B (2)', description: '', hue: 10 };

    it('starts as the default list', () => {
      expect(getRealtimeVoices()).toBe(DEFAULT_REALTIME_VOICES);
      expect(DEFAULT_REALTIME_VOICES.map(voice => voice.label)).toEqual(['Roger', 'Sarah', 'Will', 'Jessica']);
    });

    it('is what every helper reads once the server sends it', () => {
      useOfferedRealtimeVoices.getState().setVoices([own, nova]);
      useRealtimeVoicePreference.getState().setVoiceId(nova.id);

      expect(getPreferredVoiceId()).toBe(nova.id);
      expect(resolveSavedVoiceId(nova.id)).toBe(nova.id);
      expect(resolveSavedVoiceId(DEFAULT_REALTIME_VOICES[1].id)).toBeNull();
      expect(canSwitchMidCall(nova.id, null, ['Nova'])).toBe(true);
      expect(stripVoiceTags('<Nova>Hi.</Nova>')).toBe('Hi.');
      expect(stripVoiceTags('<Sarah>Hi.</Sarah>')).toBe('<Sarah>Hi.</Sarah>');
      expect(missesVoice('<Nova>Hi.</Nova>', null, null)).toBe(true);
    });

    it('can be passed in, as a live call does with the list it started with', () => {
      useOfferedRealtimeVoices.getState().setVoices([own, nova]);
      const started = DEFAULT_REALTIME_VOICES;
      const sarah = started[1];

      expect(resolveSavedVoiceId(sarah.id, started)).toBe(sarah.id);
      expect(canSwitchMidCall(sarah.id, null, ['Sarah'], started)).toBe(true);
      expect(stripVoiceTags('<Sarah>Hi.</Sarah><Nova>x</Nova>', started)).toBe('Hi.<Nova>x</Nova>');
      expect(missesVoice('<Sarah>Hi.</Sarah>', sarah.id, null, started)).toBe(false);
    });

    it('matches a label with regex characters literally', () => {
      useOfferedRealtimeVoices.getState().setVoices([own, dotted]);

      expect(stripVoiceTags('<Mr. B (2)>Hi.</Mr. B (2)>')).toBe('Hi.');
      expect(stripVoiceTags('<Mrx B (2)>Hi.</Mrx B 2>')).toBe('<Mrx B (2)>Hi.</Mrx B 2>');
    });

    it('rebuilds the tags when the list changes', () => {
      expect(stripVoiceTags('<Nova>Hi.</Nova>')).toBe('<Nova>Hi.</Nova>');
      useOfferedRealtimeVoices.getState().setVoices([own, nova]);
      expect(stripVoiceTags('<Nova>Hi.</Nova>')).toBe('Hi.');
    });
  });
});
