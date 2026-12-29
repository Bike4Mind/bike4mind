import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { READ_MAX_CHARS, openProjectDiscovery, redactSecrets, svgSize } from './projectDiscovery';

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

async function folder(files: Record<string, string | Buffer>, git = false): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-discovery-')));
  cleanup.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  if (git) execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

const APP = {
  'README.md': '# Trailmap\n\nPlan hikes.\n',
  'src/Planner.tsx': 'export const Planner = () => <button>Start planning</button>;\n',
  'src/art/hiker.png': png(256, 512),
  'src/art/map.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"></svg>',
};

const HIDDEN = {
  '.env': 'API_KEY=abc',
  '.env.local': 'API_KEY=abc',
  'certs/server.pem': 'key',
  'config/credentials.json': '{}',
  'node_modules/pkg/index.js': 'x',
  'dist/bundle.js': 'x',
  '.gitignore': 'private/\n',
  'private/notes.md': 'hidden',
};

describe.each([
  ['a git repository', true],
  ['a plain folder', false],
])('listing %s', (_name, git) => {
  it('lists project files and leaves out secrets, ignored files and build output', async () => {
    const project = await openProjectDiscovery(await folder({ ...APP, ...HIDDEN }, git));
    const { files } = await project.list();
    expect(files).toEqual(expect.arrayContaining(Object.keys(APP)));
    for (const name of Object.keys(HIDDEN).filter(name => name !== '.gitignore')) expect(files).not.toContain(name);
  });

  it('refuses to read what it does not list', async () => {
    const project = await openProjectDiscovery(await folder({ ...APP, ...HIDDEN }, git));
    for (const name of Object.keys(HIDDEN).filter(name => name !== '.gitignore')) {
      await expect(project.read(name)).rejects.toThrow(/cannot be read/);
    }
  });
});

describe('listing', () => {
  it('honours a nested .gitignore, also for a file git already tracks', async () => {
    const root = await folder(
      { ...APP, 'pkg/keep.ts': 'a', 'pkg/local.ts': 'b', 'pkg/.gitignore': 'local.ts\n' },
      true
    );
    execFileSync('git', ['add', '-f', 'pkg/local.ts'], { cwd: root });
    const project = await openProjectDiscovery(root);
    expect((await project.list()).files).toContain('pkg/keep.ts');
    expect((await project.list()).files).not.toContain('pkg/local.ts');
    await expect(project.read('pkg/local.ts')).rejects.toThrow(/cannot be read/);
  });

  it('matches every word of a query against the path and caps the result', async () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`src/list/item-${i}.ts`, 'x']));
    const project = await openProjectDiscovery(await folder({ ...APP, ...many }));
    expect((await project.list({ query: 'src planner' })).files).toEqual(['src/Planner.tsx']);
    const capped = await project.list({ query: 'item', limit: 5 });
    expect(capped.files).toHaveLength(5);
    expect(capped.total).toBe(30);
  });
});

describe('searching', () => {
  it('finds text with its line, scoped by path, and never shows a secret', async () => {
    const project = await openProjectDiscovery(
      await folder({ ...APP, ...HIDDEN, 'src/api.ts': `// planning\nconst apiKey = 'planning-1234567890';\n` })
    );
    expect(await project.search({ text: 'start PLANNING' })).toEqual({
      matches: [{ path: 'src/Planner.tsx', line: 1, text: expect.stringContaining('Start planning') }],
      complete: true,
    });
    const scoped = await project.search({ text: 'planning', query: 'api' });
    expect(scoped.matches).toEqual([{ path: 'src/api.ts', line: 1, text: '// planning' }]);
    expect((await project.search({ text: 'API_KEY=abc' })).matches).toEqual([]);
  });

  it('caps its matches and says so', async () => {
    const project = await openProjectDiscovery(await folder({ 'src/a.ts': 'hit\n'.repeat(20) }));
    const result = await project.search({ text: 'hit', limit: 3 });
    expect(result.matches).toHaveLength(3);
    expect(result.complete).toBe(false);
  });
});

describe('reading', () => {
  it('refuses paths and symlinks that leave the folder', async () => {
    const outside = await folder({ 'outside.md': 'secret plans' });
    const root = await folder(APP);
    await symlink(join(outside, 'outside.md'), join(root, 'link.md'));
    await symlink(outside, join(root, 'linked'));
    const project = await openProjectDiscovery(root);
    for (const path of ['link.md', 'linked/outside.md', '../outside.md', join(outside, 'outside.md')]) {
      await expect(project.read(path)).rejects.toThrow(/cannot be read/);
    }
  });

  it('refuses a symlink inside the folder that opens an ignored file', async () => {
    const root = await folder({ ...APP, 'pkg/.gitignore': 'local.ts\n', 'pkg/local.ts': 'hidden' }, true);
    await symlink(join(root, 'pkg/local.ts'), join(root, 'src/open.ts'));
    const project = await openProjectDiscovery(root);
    await expect(project.read('src/open.ts')).rejects.toThrow(/cannot be read/);
  });

  it('returns a long file in capped pages', async () => {
    const text = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n');
    const project = await openProjectDiscovery(await folder({ 'docs/long.md': text }));
    const first = await project.read('docs/long.md');
    expect(first.text.length).toBeLessThanOrEqual(READ_MAX_CHARS);
    expect(first.nextLine).toBeGreaterThan(1);
    const second = await project.read('docs/long.md', first.nextLine);
    expect(second.text.startsWith(`line ${first.nextLine! - 1}\n`)).toBe(true);
  });

  it('refuses binary files', async () => {
    const project = await openProjectDiscovery(await folder({ 'src/data.bin': Buffer.from([1, 0, 2]) }));
    await expect(project.read('src/data.bin')).rejects.toThrow(/not a text file/);
  });

  it('blanks credentials and keeps ordinary code that only names them', () => {
    const text = [
      `const apiKey = 'sk-live-1234567890abcdef';`,
      'const token = tokens.accent;',
      'mongodb://admin:hunter2@db/app',
      'AKIAABCDEFGHIJKLMNOP',
      'mail jane@example.com',
    ].join('\n');
    const clean = redactSecrets(text);
    expect(clean).toContain('const token = tokens.accent;');
    for (const secret of ['sk-live', 'hunter2', 'AKIA', 'jane@']) expect(clean).not.toContain(secret);
    expect(clean.split('\n')).toHaveLength(5);
  });

  it('blanks a whole private key block', () => {
    const clean = redactSecrets('a\n-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----\nb');
    expect(clean).not.toContain('MIIabc');
    expect(clean.startsWith('a\n')).toBe(true);
    expect(clean.endsWith('\nb')).toBe(true);
  });
});

describe('art', () => {
  it('finds images and SVGs with their dimensions', async () => {
    const project = await openProjectDiscovery(await folder(APP));
    expect((await project.art()).items).toEqual([
      expect.objectContaining({ path: 'src/art/hiker.png', width: 256, height: 512 }),
      expect.objectContaining({ path: 'src/art/map.svg', width: 640, height: 360 }),
    ]);
  });

  it('leaves out a renamed non-image and an image linked from outside', async () => {
    const outside = await folder({ 'photo.png': png(10, 10) });
    const root = await folder({ ...APP, 'src/art/fake.png': 'not an image' });
    await symlink(join(outside, 'photo.png'), join(root, 'src/art/photo.png'));
    const paths = (await (await openProjectDiscovery(root)).art()).items.map(item => item.path);
    expect(paths).toEqual(['src/art/hiker.png', 'src/art/map.svg']);
  });

  it('reads the size of an SVG from its attributes or its viewBox', () => {
    expect(svgSize('<svg width="24" height="12px"></svg>')).toEqual({ width: 24, height: 12 });
    expect(svgSize('<svg width="100%" viewBox="0 0 30 40"></svg>')).toEqual({ width: 30, height: 40 });
    expect(svgSize('<p>no</p>')).toBeUndefined();
  });
});
