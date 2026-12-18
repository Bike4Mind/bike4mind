// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { TutorialModule } from '../types';
import {
  csvCells,
  knownSelectorsOf,
  MEDIA_MAX_BYTES,
  unsafeLinkTargets,
  validateMedia,
  validateSheet,
  validateTutorialModule,
} from '../validate';
import { CORE_TUTORIAL_CONTENT } from '../content';
import { FIXTURE_CONTENT } from './fixture';

const moduleOf = (): TutorialModule => ({
  ...structuredClone(FIXTURE_CONTENT.intro),
  version: 1,
  revision: 0,
  enabled: true,
  steps: [...structuredClone(FIXTURE_CONTENT.steps)],
  transcript: [...structuredClone(FIXTURE_CONTENT.transcript)],
});
const known = knownSelectorsOf([moduleOf()]);
const rulesOf = (m: TutorialModule, rules?: Parameters<typeof validateTutorialModule>[1]['rules']) =>
  validateTutorialModule(m, { known, rules }).map(i => i.rule);

describe('validateTutorialModule', () => {
  it('passes the fixture', () => {
    expect(validateTutorialModule(moduleOf(), { known })).toEqual([]);
  });

  it('refuses a repeated step id', () => {
    const m = moduleOf();
    m.steps[1].id = 'open';
    expect(rulesOf(m)).toContain('unique-ids');
  });

  it('refuses turns sent out of order', () => {
    const m = moduleOf();
    m.steps[0].turn = 1;
    m.steps[1].turn = 0;
    expect(rulesOf(m)).toContain('turn-order');
  });

  it('refuses a prompt that differs from its turn', () => {
    const m = moduleOf();
    m.steps[1].prompt = 'Something else';
    expect(validateTutorialModule(m, { known })).toContainEqual(
      expect.objectContaining({ stepId: 'ask', rule: 'prompt-matches-transcript' })
    );
  });

  it('refuses an empty reply', () => {
    const m = moduleOf();
    m.transcript[0].reply = '  ';
    expect(rulesOf(m)).toContain('reply-present');
  });

  it('refuses non-ASCII copy', () => {
    const m = moduleOf();
    m.steps[2].body = 'Caf\u00e9';
    expect(rulesOf(m)).toContain('ascii');
  });

  it('refuses a javascript link', () => {
    const m = moduleOf();
    m.steps[2].body = '[go](javascript:alert(1))';
    expect(rulesOf(m)).toContain('link-scheme');
  });

  it('refuses an anchor no shipped module uses', () => {
    const m = moduleOf();
    m.steps[2].anchor = 'made-up-anchor';
    expect(rulesOf(m)).toContain('anchor-known');
  });

  it('runs only the injected rules that belong to the module', () => {
    const rule = { rule: 'custom', check: () => [{ message: 'nope' }] };
    expect(rulesOf(moduleOf(), { fixture: [rule] })).toContain('custom');
    expect(rulesOf(moduleOf(), { other: [rule] })).not.toContain('custom');
  });
});

describe('unsafeLinkTargets', () => {
  it('lets https, mailto, fragments and relative targets through', () => {
    expect(unsafeLinkTargets('[a](https://x.test) [b](mailto:a@b.test) [c](#top) [d](/path)')).toEqual([]);
  });

  it('catches inline, reference and autolink targets', () => {
    expect(unsafeLinkTargets('[a](javascript:x)')).toEqual(['javascript:x']);
    expect(unsafeLinkTargets('[a]: data:text/html,x')).toEqual(['data:text/html,x']);
    expect(unsafeLinkTargets('<vbscript:x>')).toEqual(['vbscript:x']);
  });
});

describe('sheet rules', () => {
  it('reads quoted cells', () => {
    expect(csvCells('a,"b,c"\n1,2\n')).toEqual(['a', 'b,c', '1', '2']);
  });

  it('accepts a small csv and refuses an oversized one', () => {
    expect(validateSheet({ name: 'a.csv', csv: 'a,b\n1,2\n' })).toEqual([]);
    expect(validateSheet({ name: 'a.csv', csv: 'x'.repeat(70 * 1024) }).length).toBeGreaterThan(0);
  });
});

describe('media rules', () => {
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');
  const rules = (issues: { rule: string }[]) => issues.map(i => i.rule);

  it('accepts a small png named .png', () => {
    expect(validateMedia({ name: 'sample.png', mimeType: 'image/png', base64: b64([...PNG, 0]) })).toEqual([]);
  });

  it('accepts jpeg and webp by their signatures', () => {
    expect(validateMedia({ name: 'a.jpg', mimeType: 'image/jpeg', base64: b64([0xff, 0xd8, 0xff, 0xe0]) })).toEqual([]);
    const webp = [0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50];
    expect(validateMedia({ name: 'a.webp', mimeType: 'image/webp', base64: b64(webp) })).toEqual([]);
  });

  it('refuses a name that does not end in the type', () => {
    expect(rules(validateMedia({ name: 'sample.svg', mimeType: 'image/png', base64: b64(PNG) }))).toEqual([
      'media-name',
    ]);
  });

  it('refuses bytes that are not the type they claim', () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString('base64');
    expect(rules(validateMedia({ name: 'a.png', mimeType: 'image/png', base64: svg }))).toEqual(['media-bytes']);
  });

  it('refuses something that is not base64', () => {
    expect(rules(validateMedia({ name: 'a.png', mimeType: 'image/png', base64: 'not base64!' }))).toEqual([
      'media-bytes',
    ]);
  });

  it('refuses a type outside the list', () => {
    const issues = validateMedia({ name: 'a.svg', mimeType: 'image/svg+xml' as never, base64: b64(PNG) });
    expect(rules(issues)).toEqual(['media-type']);
  });

  it('refuses an oversized file', () => {
    const big = b64([...PNG, ...new Array(MEDIA_MAX_BYTES).fill(0)]);
    expect(rules(validateMedia({ name: 'a.png', mimeType: 'image/png', base64: big }))).toEqual(['media-size']);
  });
});

describe('the shipped core tutorials', () => {
  it('validates every module against the selectors the shipped modules name', () => {
    const modules = CORE_TUTORIAL_CONTENT.map(t => ({
      ...t.intro,
      version: t.version,
      revision: 0,
      enabled: t.enabled,
      steps: [...t.steps],
      transcript: [...t.transcript],
    }));
    const known = knownSelectorsOf(modules);
    for (const m of modules) expect(validateTutorialModule(m, { known }), m.id).toEqual([]);
  });
});
