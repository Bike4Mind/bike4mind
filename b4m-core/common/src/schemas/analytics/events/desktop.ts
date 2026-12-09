import { IBaseEvent } from '../../../types';

export enum DesktopEvents {
  AMBIENT_GLOW_CHOICE = 'desktop_ambient_glow_choice',
}

/** Where an ambient glow choice was made: a prompt button, the prompt closed without one, or Settings. */
export type DesktopAmbientGlowChoiceSource = 'prompt' | 'prompt_dismissed' | 'settings';

interface IDesktopAmbientGlowChoiceEvent extends IBaseEvent {
  type: DesktopEvents.AMBIENT_GLOW_CHOICE;
  metadata: { enabled: boolean; source: DesktopAmbientGlowChoiceSource };
}

export type DesktopEventPayload = IDesktopAmbientGlowChoiceEvent;
