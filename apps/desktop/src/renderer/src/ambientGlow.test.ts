// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { AMBIENT_WASH, ambientGlow, useAmbientGlowPreference } from './ambientGlow';

describe('ambientGlow', () => {
  it('keeps the sign-in screen glow it was lifted from', () => {
    expect(ambientGlow()).toBe(
      'radial-gradient(ellipse at 50% 35%, var(--joy-palette-primary-softBg) 0%, transparent 65%)'
    );
  });

  it('moves only the horizontal centre for screens with a side column', () => {
    expect(ambientGlow('60%')).toContain('ellipse at 60% 35%');
  });

  it('builds the wash from the same theme token, so light and dark each get their own tint', () => {
    expect(AMBIENT_WASH).toContain('var(--joy-palette-primary-softBg)');
    expect(AMBIENT_WASH).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});

describe('the ambient glow preference', () => {
  const STORAGE_KEY = 'b4m.appearance.ambientGlow';

  afterEach(() => {
    localStorage.removeItem(STORAGE_KEY);
    useAmbientGlowPreference.setState({ enabled: true, promptSeen: false });
  });

  it('is on by default', () => {
    expect(useAmbientGlowPreference.getState().enabled).toBe(true);
  });

  it('remembers turning it off', () => {
    useAmbientGlowPreference.getState().setEnabled(false);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}')).toMatchObject({ state: { enabled: false } });
  });

  it('remembers that the one-time prompt was answered', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: { enabled: true, promptSeen: true }, version: 0 }));
    await useAmbientGlowPreference.persist.rehydrate();
    expect(useAmbientGlowPreference.getState().promptSeen).toBe(true);
  });

  it('restores a saved choice and ignores a malformed one', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: { enabled: false }, version: 0 }));
    await useAmbientGlowPreference.persist.rehydrate();
    expect(useAmbientGlowPreference.getState().enabled).toBe(false);

    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: { enabled: 'nope' }, version: 0 }));
    useAmbientGlowPreference.setState({ enabled: true });
    await useAmbientGlowPreference.persist.rehydrate();
    expect(useAmbientGlowPreference.getState().enabled).toBe(true);
  });
});
