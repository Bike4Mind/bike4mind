import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_TUTORIAL_CONTENT } from './content';

// The draft validator treats any anchor a shipped module uses as known, so only this ties every walk to the
// client: a renamed or removed testid would otherwise drop the ring or the dock clearance with every test green.
const repoRoot = path.resolve(__dirname, '../../../..');
const CLIENT_APP = 'apps/client/app';

// Testids the client does not write as a `data-testid="..."` literal (built from a template, or passed in as a prop
// default): each lists the source fragments that together produce it. A fragment is searched in its own file, not
// the whole client.
const INDIRECT: Record<string, ReadonlyArray<readonly [file: string, fragment: string]>> = {
  'html-artifact-expand-btn': [
    ['components/GenAI/ArtifactPreviewCard.tsx', 'data-testid={`${testIdPrefix}-artifact-expand-btn`}'],
    ['components/GenAI/HtmlArtifactPreviewCard.tsx', 'testIdPrefix="html"'],
  ],
  'new-project-btn': [
    ['components/Project/CreateModal.tsx', "testId = 'new-project-btn'"],
    ['components/Project/CreateModal.tsx', 'data-testid={testId}'],
  ],
};

// Checked beside the module that uses them (see projects.anchors.repo.test.ts).
const CHECKED_ELSEWHERE = new Set(['sidenav-nav-projects']);

const clientSource = execFileSync('git', ['ls-files', '-z', '--', CLIENT_APP], {
  cwd: repoRoot,
  maxBuffer: 64 * 1024 * 1024,
})
  .toString()
  .split('\0')
  .filter(file => /\.(?:[cm]?[jt]sx?)$/.test(file) && !/\.test\./.test(file))
  .map(file => readFileSync(path.join(repoRoot, file), 'utf8'))
  .join('\n');

const clientHas = (id: string) =>
  new RegExp(`data-testid=\\{?["']${escape(id)}["']|["']data-testid["']: ["']${escape(id)}["']`).test(clientSource);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const testIdsOf = (selector: string) => [...selector.matchAll(/\[data-testid="([^"]+)"\]/g)].map(match => match[1]);

// The guided steps also read testids from their params: an element to wait for and an input to fill.
const paramTestIds = (params: unknown) => {
  const { completeWhen, fill } = (params ?? {}) as { completeWhen?: { element?: string }; fill?: { testid?: string } };
  return [completeWhen?.element, fill?.testid].filter((id): id is string => Boolean(id));
};

const steps = CORE_TUTORIAL_CONTENT.flatMap(({ intro, steps }) => steps.map(step => ({ module: intro.id, step })));

describe('the core tutorial selectors', () => {
  it('reads a testid out of every anchorScope and avoid selector', () => {
    for (const { module, step } of steps) {
      for (const selector of [step.anchorScope, step.avoid]) {
        if (selector !== undefined) expect(testIdsOf(selector), `${module}/${step.id}`).not.toEqual([]);
      }
    }
  });

  const usedBy = new Map<string, Set<string>>();
  for (const { module, step } of steps) {
    const ids = [
      ...(step.anchor ? [step.anchor] : []),
      ...testIdsOf(step.anchorScope ?? ''),
      ...testIdsOf(step.avoid ?? ''),
      ...paramTestIds(step.params),
    ];
    for (const id of ids) usedBy.set(id, (usedBy.get(id) ?? new Set()).add(`${module}/${step.id}`));
  }

  it.each(
    [...usedBy]
      .filter(([id]) => !(id in INDIRECT) && !CHECKED_ELSEWHERE.has(id))
      .map(([id, users]) => [id, [...users].join(', ')])
  )('finds testid "%s" in the client (used by %s)', id => {
    expect(clientHas(id)).toBe(true);
  });

  it.each(Object.entries(INDIRECT).map(([id, parts]) => [id, parts] as const))(
    'finds the source that produces testid "%s"',
    (id, parts) => {
      expect(usedBy.has(id), 'no module uses it any more; drop the entry').toBe(true);
      for (const [file, fragment] of parts) {
        const source = readFileSync(path.join(repoRoot, CLIENT_APP, file), 'utf8');
        expect(source, file).toContain(fragment);
      }
    }
  );

  it.each([...CHECKED_ELSEWHERE])('still uses testid "%s", checked beside its module', id => {
    expect(usedBy.has(id), 'no module uses it any more; drop the entry').toBe(true);
  });
});
