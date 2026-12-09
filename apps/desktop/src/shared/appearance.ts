/**
 * Where an Ambient glow choice was made. Mirrors `DesktopAmbientGlowChoiceSource` in
 * b4m-core/common (schemas/analytics/events/desktop.ts); keep the two in sync.
 */
export const AMBIENT_GLOW_CHOICE_SOURCES = ['prompt', 'prompt_dismissed', 'settings'] as const;
export type AmbientGlowChoiceSource = (typeof AMBIENT_GLOW_CHOICE_SOURCES)[number];

export type AmbientGlowChoice = { enabled: boolean; source: AmbientGlowChoiceSource };
