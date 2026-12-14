import { cp, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Builds a git fixture once per test file and hands each test its own copy, which saves every
 * test the git processes that built it. A copy's index no longer matches its files' inodes, so
 * git re-reads them on the first status; nothing it reports changes.
 */
export function gitFixture(
  prefix: string,
  build: (root: string) => Promise<void>,
  /** The files, relative to the root, where git wrote the fixture's absolute path. */
  pathFiles: readonly string[]
): () => Promise<string> {
  let template: Promise<string> | undefined;
  return async () => {
    template ??= (async () => {
      const root = await freshRoot(`${prefix}template-`);
      await withoutBackgroundMaintenance(build, root);
      return root;
    })();
    const from = await template;
    const root = await freshRoot(prefix);
    await cp(from, root, { recursive: true, preserveTimestamps: true });
    await Promise.all(
      pathFiles.map(async file => {
        const path = join(root, file);
        await writeFile(path, (await readFile(path, 'utf8')).replaceAll(from, root), 'utf8');
      })
    );
    return root;
  };
}

/**
 * `git commit` starts a detached `git maintenance run --auto`, which creates and removes lock files
 * under .git while the template is being copied, so the copy's lstat hits ENOENT. Turning auto
 * maintenance off for the build leaves nothing running in the template.
 */
async function withoutBackgroundMaintenance(build: (root: string) => Promise<void>, root: string): Promise<void> {
  const settings = {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'maintenance.auto',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'gc.auto',
    GIT_CONFIG_VALUE_1: '0',
  };
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  try {
    await build(root);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// realpath because on macOS tmpdir() is a symlink into /private and git reports resolved paths.
const freshRoot = async (prefix: string) => realpath(await mkdtemp(join(tmpdir(), prefix)));
