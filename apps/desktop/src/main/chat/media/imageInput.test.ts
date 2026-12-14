import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireOutsideSandbox } from '../../../../vitest.sandboxGuard';
import { sandboxedHome } from '../../../../vitest.tempRoot';
import { beforeEach, describe, expect, it } from 'vitest';
import { isProjectSettingsPath } from '../permissions/protectedPlaces';
import { PathAccessDenied } from '../tools/paths';
import type { ToolContext } from '../tools/types';
import { MediaStore } from './MediaStore';
import { resolveInputImage } from './imageInput';

describe('input image secret protection', () => {
  let root: string;
  let context: ToolContext;
  let store: MediaStore;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'b4m-image-input-')));
    const home = await realpath(sandboxedHome());
    context = { roots: [root, home], signal: new AbortController().signal };
    store = new MediaStore(join(root, 'media'));
    await mkdir(join(home, '.claude'), { recursive: true });
  });

  it.each(['.claude/settings.json', '.claude/.credentials.json', '.claude.json.backup'])(
    'refuses an image alias of %s before upload',
    async relative => {
      const secret = join(sandboxedHome(), relative);
      // The same test the sandbox profile applies, so the guard cannot drift from the deny rule.
      if (isProjectSettingsPath(secret)) requireOutsideSandbox();
      await writeFile(secret, 'SECRET', 'utf8');
      const alias = join(root, 'frame.png');
      await symlink(secret, alias);
      await expect(resolveInputImage(undefined, alias, context, store)).rejects.toBeInstanceOf(PathAccessDenied);
    }
  );

  it('accepts an ordinary image inside the Claude skills folder', async () => {
    const image = join(sandboxedHome(), '.claude', 'skills', 'example', 'frame.png');
    await mkdir(join(image, '..'), { recursive: true });
    await writeFile(image, 'image', 'utf8');
    await expect(resolveInputImage(undefined, image, context, store)).resolves.toMatchObject({
      kind: 'file',
      mimeType: 'image/png',
      size: 5,
    });
  });
});
