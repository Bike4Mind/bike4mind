import type { SceneDialogueTokens } from '@shared/mods';
import type { SceneDefinition } from './sceneDefinition';

/**
 * The Tavern's dialogue look: dark wood by night, parchment by day. Every scene that sets no
 * `look.dialogue` draws with it, so a skin or a scene written before the tokens existed is unchanged.
 */
export const TAVERN_DIALOGUE: SceneDialogueTokens = {
  light: {
    panel: 'linear-gradient(#f5e8c8, #ecd9ad)',
    frame: '#8b6a3d',
    inner: '#5a3d1e',
    accent: '#2f6fe0',
    accentInk: '#fff',
    accentEdge: '#9cc0ff',
    name: '#7a3d10',
    ink: '#3b2a17',
    muted: '#6b5538',
    button: '#f8eed6',
    buttonInk: '#3b2a17',
    keyBg: '#efe0bb',
    codeBg: '#fffaf0',
    codeInk: '#2b2015',
    gutter: '#9c8462',
    note: '#efdcb0',
    noteInk: '#2a1d10',
    noteEdge: '#8a6a3c',
    pin: '#c0392b',
    pinEdge: '#5e1a12',
    cork: '#9a7046',
  },
  dark: {
    panel: 'linear-gradient(#2e1f14, #24180f)',
    frame: '#7a5430',
    inner: '#120b06',
    accent: '#2f6fe0',
    accentInk: '#fff',
    accentEdge: '#9cc0ff',
    name: '#ffd98a',
    ink: '#f3e6cf',
    muted: '#c9b391',
    button: '#3a2817',
    buttonInk: '#f3e6cf',
    keyBg: '#1a110a',
    codeBg: '#120c07',
    codeInk: '#e9e1d2',
    gutter: '#7d6850',
    note: '#efdcb0',
    noteInk: '#2a1d10',
    noteEdge: '#8a6a3c',
    pin: '#c0392b',
    pinEdge: '#5e1a12',
    cork: '#9a7046',
  },
  font: 'Georgia, serif',
  radius: 4,
  edge: 'framed',
  rule: 0,
  portrait: 'square',
  shadow: '#1f1208',
  bubble: {
    fill: 'rgba(255, 250, 240, 0.94)',
    border: '#2a1d10',
    ink: '#2a1d10',
    hover: '#fff7df',
    strong: '#3d2a17',
    replyFill: 'rgba(255, 250, 240, 0.96)',
    link: '#6b4523',
    linkActive: '#4a2e14',
    chipFill: 'rgba(20, 12, 6, 0.85)',
    chipInk: '#fbe9c8',
    option: 'rgba(255, 250, 240, 0.7)',
  },
};

/** The tokens for one app theme: the scene's tone for it, flattened over the colours shared by both. */
export type DialogueLook = Omit<SceneDialogueTokens, 'light' | 'dark'> & SceneDialogueTokens['light'];

/** What `look.dialogue` says for the given theme, or the Tavern's when the scene sets none. */
export function resolveDialogue(scene: Pick<SceneDefinition, 'look'>, mode: 'light' | 'dark'): DialogueLook {
  const { light, dark, ...shared } = scene.look.dialogue ?? TAVERN_DIALOGUE;
  return { ...shared, ...(mode === 'dark' ? dark : light) };
}
