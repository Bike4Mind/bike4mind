import { describe, expect, it } from 'vitest';
import { sceneDialogueSchema } from '@shared/mods';
import { resolveDialogue, TAVERN_DIALOGUE } from './dialogueTokens';
import { SCENE_VIEW_IDS, registeredScene } from './registeredScenes';
import { TAVERN_SCENE } from '../tavern/tavernScene';
import { OFFICE_SCENE } from '../office/officeScene';
import { AQUARIUM_SCENE } from '../aquarium/aquariumScene';
import { TEST_SCENE } from './testScene';

describe('resolveDialogue', () => {
  it.each(SCENE_VIEW_IDS)('gives the %s scene complete tokens in light and dark', view => {
    const scene = registeredScene(view);
    if (!scene) throw new Error(`${view} is not a framework scene`);
    expect(scene.look.dialogue, `${view} sets look.dialogue`).toBeDefined();
    for (const mode of ['light', 'dark'] as const) {
      const look = resolveDialogue(scene, mode);
      const { light, dark, ...shared } = sceneDialogueSchema.parse(scene.look.dialogue);
      expect(look).toEqual({ ...shared, ...(mode === 'dark' ? dark : light) });
      for (const [token, value] of Object.entries(look.bubble)) expect(value, `bubble.${token}`).not.toBe('');
    }
  });

  it("falls back to the Tavern's tokens when a scene sets none", () => {
    expect(TEST_SCENE.look.dialogue).toBeUndefined();
    expect(resolveDialogue(TEST_SCENE, 'dark')).toEqual(resolveDialogue(TAVERN_SCENE, 'dark'));
    expect(resolveDialogue(TEST_SCENE, 'light').font).toBe(TAVERN_DIALOGUE.font);
  });

  // The values the Tavern drew with before the tokens existed (SceneDialogue WOOD/PARCHMENT, HostReply, QuestBoard, bubbles).
  it('reproduces the Tavern as it always drew', () => {
    const wood = resolveDialogue(TAVERN_SCENE, 'dark');
    const parchment = resolveDialogue(TAVERN_SCENE, 'light');
    expect(wood).toMatchObject({
      panel: 'linear-gradient(#2e1f14, #24180f)',
      frame: '#7a5430',
      inner: '#120b06',
      ink: '#f3e6cf',
      name: '#ffd98a',
      muted: '#c9b391',
      codeBg: '#120c07',
      codeInk: '#e9e1d2',
      gutter: '#7d6850',
      button: '#3a2817',
      buttonInk: '#f3e6cf',
      keyBg: '#1a110a',
    });
    expect(parchment).toMatchObject({
      panel: 'linear-gradient(#f5e8c8, #ecd9ad)',
      frame: '#8b6a3d',
      inner: '#5a3d1e',
      ink: '#3b2a17',
      name: '#7a3d10',
      muted: '#6b5538',
      codeBg: '#fffaf0',
      codeInk: '#2b2015',
      gutter: '#9c8462',
      button: '#f8eed6',
      buttonInk: '#3b2a17',
      keyBg: '#efe0bb',
    });
    for (const look of [wood, parchment]) {
      expect(look).toMatchObject({
        font: 'Georgia, serif',
        radius: 4,
        edge: 'framed',
        accent: '#2f6fe0',
        accentEdge: '#9cc0ff',
        note: '#efdcb0',
        noteInk: '#2a1d10',
        noteEdge: '#8a6a3c',
        pin: '#c0392b',
        pinEdge: '#5e1a12',
        cork: '#9a7046',
        shadow: '#1f1208',
      });
      expect(look.bubble).toMatchObject({
        fill: 'rgba(255, 250, 240, 0.94)',
        border: '#2a1d10',
        replyFill: 'rgba(255, 250, 240, 0.96)',
        link: '#6b4523',
        linkActive: '#4a2e14',
      });
    }
  });

  it('leaves the Office and the Aquarium free of the Tavern serif and parchment', () => {
    for (const scene of [OFFICE_SCENE, AQUARIUM_SCENE]) {
      for (const mode of ['light', 'dark'] as const) {
        const look = resolveDialogue(scene, mode);
        expect(look.font).not.toContain('Georgia');
        expect(look.note).not.toBe('#efdcb0');
        expect(look.panel).not.toBe(resolveDialogue(TAVERN_SCENE, mode).panel);
      }
    }
    expect(resolveDialogue(OFFICE_SCENE, 'light')).toMatchObject({
      panel: '#f7f8f3',
      frame: '#aebbab',
      accent: '#34493c',
      name: '#27382d',
      ink: '#33403a',
      rule: 4,
      radius: 2,
    });
    expect(resolveDialogue(OFFICE_SCENE, 'dark')).toMatchObject({
      panel: '#222d2a',
      frame: '#4c5f58',
      name: '#e8efd8',
    });
    expect(resolveDialogue(AQUARIUM_SCENE, 'light')).toMatchObject({
      panel: 'linear-gradient(#eef6f7, #dbe9eb)',
      frame: '#a9bec3',
      name: '#1d4a55',
      accent: '#2b7a8a',
      radius: 10,
      portrait: 'round',
    });
    expect(resolveDialogue(AQUARIUM_SCENE, 'dark')).toMatchObject({ panel: '#1d2c31', frame: '#49616a' });
  });
});

describe('sceneDialogueSchema', () => {
  it('refuses a value that could load an image or break out of a style', () => {
    const bad = { ...TAVERN_DIALOGUE, light: { ...TAVERN_DIALOGUE.light, panel: 'url(https://example.test/a.png)' } };
    expect(sceneDialogueSchema.safeParse(bad).success).toBe(false);
    const font = { ...TAVERN_DIALOGUE, font: 'Georgia; background: red' };
    expect(sceneDialogueSchema.safeParse(font).success).toBe(false);
  });
});
