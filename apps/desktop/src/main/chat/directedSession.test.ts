import { describe, expect, it, vi } from 'vitest';
import { buildDirectorSystemContext, directorContextLead } from '@bike4mind/common';
import {
  DIRECT_ONE_TURN_RULE,
  LOCAL_FILM_SCENES_RULE,
  LOCAL_SCENES_RULE,
  authoredScenesRule,
  directLocalStepsRule,
  loadDirectorBriefing,
  withDirectorContext,
} from './directedSession';
import { pickSceneTemplate } from './productions/localGeneration/sceneStyle';

const ID = 'a'.repeat(24);

describe('directed session', () => {
  it('appends the director context to the system message of a directed session', () => {
    const message = withDirectorContext({ role: 'system', content: 'base', cacheSplitAt: 3 }, ID, undefined);
    expect(message.content).toBe(`base\n\n${buildDirectorSystemContext(ID)} ${DIRECT_ONE_TURN_RULE}`);
    expect(String(message.content)).toContain(directorContextLead(ID));
    expect(message.cacheSplitAt).toBe(3);
  });

  it('tells the director to run the whole pipeline in one turn', () => {
    const content = String(withDirectorContext({ role: 'system', content: 'base' }, ID, undefined).content);
    expect(content).toMatch(/When a message asks for a new or changed cut, carry the work .* in this one\s+turn/);
    expect(content).toMatch(/never end the turn while a tool reports jobs still running/i);
  });

  it('appends the project kit after the director context', () => {
    const message = withDirectorContext({ role: 'system', content: 'base' }, ID, undefined, [], null, 'Project kit: x');
    expect(message.content).toBe(`base\n\n${buildDirectorSystemContext(ID)} ${DIRECT_ONE_TURN_RULE}\n\nProject kit: x`);
  });

  it('points the linked-folder line at the kit when one is carried', () => {
    const withKit = String(
      withDirectorContext({ role: 'system', content: 'base' }, ID, undefined, [], '/tmp/app', 'Project kit: x').content
    );
    expect(withKit).toContain('/tmp/app. You have no file access to it');
    expect(withKit).toContain('the project kit below holds what was read from it');
    expect(withKit.endsWith('\n\nProject kit: x')).toBe(true);
    const without = String(
      withDirectorContext({ role: 'system', content: 'base' }, ID, undefined, [], '/tmp/app').content
    );
    expect(without).toContain('You have no file access to it, so do not try to read it.');
    expect(without).not.toContain('project kit');
  });

  it('carries no project kit for an undirected session', () => {
    const message = { role: 'system' as const, content: 'base' };
    expect(withDirectorContext(message, undefined, undefined, [], '/tmp/app', 'Project kit: x')).toBe(message);
  });

  it('tells the director which steps run locally, and nothing when none do', () => {
    const local = String(withDirectorContext({ role: 'system', content: 'base' }, ID, undefined, ['clips']).content);
    expect(local.endsWith(directLocalStepsRule(['clips']))).toBe(true);
    expect(local).toMatch(/run on the user's computer and spend no credits: clips/);
    const cloud = String(withDirectorContext({ role: 'system', content: 'base' }, ID, undefined, []).content);
    expect(cloud).toBe(`base\n\n${buildDirectorSystemContext(ID)} ${DIRECT_ONE_TURN_RULE}`);
  });

  it('says what rendered local shots can show, only when the key frames are rendered', () => {
    const context = (localScenes: boolean) =>
      String(
        withDirectorContext({ role: 'system', content: 'base' }, ID, undefined, ['images'], null, 'kit', localScenes)
          .content
      );
    expect(context(true)).toContain(`${LOCAL_SCENES_RULE}\n\nkit`);
    expect(context(false)).not.toContain(LOCAL_SCENES_RULE);
  });

  it('asks a local short film for no hook or call to action', () => {
    const film = { template: 'short_film' as const, durationMs: 60_000 };
    const content = String(
      withDirectorContext({ role: 'system', content: 'base' }, ID, film, ['images'], null, undefined, true).content
    );
    expect(content).toContain(LOCAL_FILM_SCENES_RULE);
    expect(content).not.toContain(LOCAL_SCENES_RULE);
    expect(LOCAL_FILM_SCENES_RULE).not.toMatch(/hook|call to action/);
  });

  it('names intents the scene templates recognise', () => {
    const screens = { screens: true };
    const pick = (intent: string) =>
      pickSceneTemplate({ text: { headline: 'Hi' }, intent, index: 1, count: 4 }, screens);
    for (const intent of ['hook', 'feature', 'call to action']) expect(LOCAL_SCENES_RULE).toContain(`"${intent}"`);
    expect(['hook', 'feature', 'call to action'].map(pick)).toEqual(['kinetic-headline', 'product-screen', 'end-card']);
  });

  it('leaves an undirected session alone', () => {
    const message = { role: 'system' as const, content: 'base' };
    expect(withDirectorContext(message, undefined, undefined)).toBe(message);
  });

  it('directs a short film with the film context', () => {
    const message = withDirectorContext({ role: 'system', content: 'base' }, ID, {
      template: 'short_film',
      durationMs: 60_000,
    });
    expect(String(message.content)).toContain('short film');
  });

  it('reads the briefing from the production on each turn', async () => {
    const get = vi.fn(async () => ({
      template: 'short_film',
      brief: { tone: 'tense' },
      timeline: { durationMs: 30_000, outputs: [{ aspectRatio: '9:16' }, { aspectRatio: '1:1' }] },
    }));
    const briefing = await loadDirectorBriefing({ compositionId: ID, client: { get } } as never, () => undefined);
    expect(get).toHaveBeenCalledWith(ID);
    expect(briefing).toMatchObject({
      template: 'short_film',
      tone: 'tense',
      durationMs: 30_000,
      aspectRatios: ['9:16', '1:1'],
    });
  });

  it('directs as an ad when the production cannot be read', async () => {
    const warn = vi.fn();
    const briefing = await loadDirectorBriefing(
      { compositionId: ID, client: { get: async () => Promise.reject(new Error('gone')) } } as never,
      warn
    );
    expect(briefing).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });
});

describe('a production with a look', () => {
  const content = (localScenes: boolean, authoredScenes: boolean, folder: string | null = '/tmp/app') =>
    String(
      withDirectorContext(
        { role: 'system', content: 'base' },
        ID,
        { template: 'ad_campaign' },
        [],
        folder,
        undefined,
        localScenes,
        authoredScenes,
        { id: 'paper-collage', scenesOff: 'no CLI.' }
      ).content
    );

  it('sends the director to the look tool and asks for the real product, without the bulk of the look', () => {
    const said = content(true, true);
    expect(said).toContain('Call studio_style once');
    expect(said).toContain('must show the product itself');
    expect(said).toContain('call it "the Paper collage template"');
    expect(said).toContain('studio_template_shots, every shot in one call');
    expect(said).toContain('never redo a shot that passed');
    expect(said).not.toContain('For each shot call studio_scene');
    expect(said).not.toContain('look.place');
    expect(said).not.toContain('No project folder is linked');
    expect(content(true, true, null)).toContain('No project folder is linked');
  });

  it('puts the style in every prompt when the pictures are generated', () => {
    const said = content(false, false);
    expect(said).toMatch(/end every image prompt with this style.*handmade paper collage/);
    expect(said).not.toContain('studio_style');
  });

  it('makes the director say so when the look cannot be applied', () => {
    expect(content(true, false)).toMatch(/cannot be applied this turn, because no CLI\. Tell the user/);
  });

  const said = (
    look: Parameters<typeof withDirectorContext>[8],
    otherLooks: Parameters<typeof withDirectorContext>[9],
    authoredScenes = true
  ) =>
    String(
      withDirectorContext(
        { role: 'system', content: 'base' },
        ID,
        { template: 'ad_campaign' },
        [],
        null,
        undefined,
        authoredScenes,
        authoredScenes,
        look,
        otherLooks
      ).content
    );

  it('gives the reason, and no cloud style, when Local tools can make no picture here', () => {
    const text = said({ id: 'paper-collage', localOff: 'nothing local can run.' }, [], false);
    expect(text).toMatch(/cannot be applied this turn, because nothing local can run\. Tell the user/);
    expect(text).not.toContain('end every image prompt');
  });

  it('names the shots that keep their old look after it is changed or cleared', () => {
    const old = [{ shotId: 'shot-2', look: 'cinematic' as const }];
    const changed = said({ id: 'paper-collage' }, old);
    expect(changed).toMatch(/before this template was chosen.*keep their old template.*shot-2 \(Cinematic\)/);
    const cleared = said(undefined, old);
    expect(cleared).toMatch(/cleared the template.*keep their old template.*shot-2 \(Cinematic\)/);
    expect(said(undefined, old, false)).toContain('cannot be written again this turn');
    expect(said(undefined, [])).not.toMatch(/old template/);
  });
});

describe('a director that writes its own scenes', () => {
  const content = (template: 'ad_campaign' | 'short_film', captions = true) =>
    String(
      withDirectorContext(
        { role: 'system', content: 'base' },
        ID,
        { template, steps: { captions } },
        ['images', 'clips'],
        '/tmp/app',
        'kit',
        true,
        true
      ).content
    );

  it('gets the scene rule instead of the template rule, and is not told it cannot read the folder', () => {
    expect(content('ad_campaign')).toContain(authoredScenesRule(false, true));
    expect(content('ad_campaign')).not.toContain(LOCAL_SCENES_RULE);
    expect(content('ad_campaign')).not.toContain('You have no file');
  });

  it('asks for a call to action only in an ad, and for caption room only with captions on', () => {
    expect(authoredScenesRule(false, true)).toContain('call to action');
    expect(authoredScenesRule(true, true)).not.toContain('call to action');
    expect(content('ad_campaign')).toContain('Captions cover the bottom');
    expect(content('ad_campaign', false)).not.toContain('Captions cover the bottom');
  });

  it('asks for one scene that fits every shape, with the caption area of each', () => {
    const rule = authoredScenesRule(false, true, ['16:9', '9:16', '1:1']);
    for (const size of ['16:9 (1920x1080)', '9:16 (1080x1920)', '1:1 (1080x1080)']) expect(rule).toContain(size);
    expect(rule).toMatch(/never cropped/);
    const covered = (ratio: string) => Number(new RegExp(`(\\d+)% of the height in ${ratio}`).exec(rule)![1]);
    expect(covered('9:16')).toBeGreaterThan(covered('16:9'));
    expect(authoredScenesRule(false, true, ['16:9'])).not.toMatch(/never cropped/);
  });

  it('keeps writing scenes by hand without a template', () => {
    expect(content('ad_campaign')).toContain('For each shot call studio_scene');
    expect(content('ad_campaign')).not.toContain('studio_template_shots');
  });

  it('names no particular product', () => {
    expect(authoredScenesRule(false, true)).not.toMatch(/bike4mind|tavern|orchestrat/i);
  });
});
