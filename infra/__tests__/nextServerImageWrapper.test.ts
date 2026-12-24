/** @vitest-environment node */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  copyBundleForImage,
  handlerFileExtension,
  SERVER_IMAGE_HANDLER_FILE,
  serverHandlerWrapper,
  serverImageCommand,
} from '../nextServerImageWrapper';
import { balanced, stripComments } from './helpers/infraSource';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const dirs: string[] = [];
afterAll(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'next-server-image-'));
  dirs.push(dir);
  return dir;
}

function listFiles(dir: string, relative = ''): string[] {
  return readdirSync(path.join(dir, relative), { withFileTypes: true }).flatMap(entry => {
    const entryPath = path.join(relative, entry.name);
    return entry.isDirectory() ? listFiles(dir, entryPath) : [entryPath];
  });
}

describe('copyBundleForImage', () => {
  function bundle() {
    const root = tempDir();
    const source = path.join(root, 'bundle');
    const outside = path.join(root, 'outside');
    mkdirSync(path.join(source, 'node_modules/pkg'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(source, 'index.mjs'), 'export const handler = () => {};');
    writeFileSync(path.join(source, 'node_modules/pkg/index.js'), 'module.exports = 1;');
    writeFileSync(path.join(outside, 'linked.js'), 'linked content');
    symlinkSync(path.join(outside, 'linked.js'), path.join(source, 'linked.js'));
    symlinkSync(outside, path.join(source, 'linked-dir'));
    symlinkSync('../missing-package', path.join(source, 'node_modules/dangling'));
    return { root, source, outside };
  }

  it('copies files and recreates every symlink as the same link, dangling ones included, as SST zips them', () => {
    const { root, source, outside } = bundle();
    const target = path.join(root, 'image');
    copyBundleForImage(source, target);
    expect(listFiles(target).sort()).toEqual(
      ['index.mjs', 'linked-dir', 'linked.js', 'node_modules/dangling', 'node_modules/pkg/index.js'].map(file =>
        path.join(...file.split('/'))
      )
    );
    for (const link of ['linked.js', 'linked-dir', 'node_modules/dangling']) {
      expect(lstatSync(path.join(target, link)).isSymbolicLink(), link).toBe(true);
      expect(readlinkSync(path.join(target, link))).toBe(readlinkSync(path.join(source, link)));
    }
    expect(readlinkSync(path.join(target, 'linked-dir'))).toBe(outside);
  });

  it('hashes the same bundle to the same value and a changed file to a different one', () => {
    const { root, source } = bundle();
    const first = copyBundleForImage(source, path.join(root, 'a'));
    expect(copyBundleForImage(source, path.join(root, 'b'))).toBe(first);
    writeFileSync(path.join(source, 'index.mjs'), 'export const handler = () => 1;');
    expect(copyBundleForImage(source, path.join(root, 'c'))).not.toBe(first);
  });

  it('empties a stale target before copying', () => {
    const { root, source } = bundle();
    const target = path.join(root, 'image');
    mkdirSync(target);
    writeFileSync(path.join(target, 'stale.js'), '');
    copyBundleForImage(source, target);
    expect(listFiles(target)).not.toContain('stale.js');
  });
});

describe('handler resolution', () => {
  it('finds the handler file extension SST would use, and fails loudly without one', () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'index.mjs'), '');
    expect(handlerFileExtension(dir, 'index.handler')).toBe('.mjs');
    expect(() => handlerFileExtension(dir, 'missing.handler')).toThrow(/Could not find handler file/);
  });

  it('points the image command at the wrapper next to the original handler', () => {
    expect(serverImageCommand('index.handler')).toBe('server-image-index.handler');
    expect(serverImageCommand('server/index.handler')).toBe('server/server-image-index.handler');
    expect(
      serverHandlerWrapper({
        handler: 'server/index.handler',
        handlerFileExtension: '.mjs',
        injections: [],
        streaming: false,
      }).fileName
    ).toBe(`server/${SERVER_IMAGE_HANDLER_FILE}`);
  });
});

describe('web.ts wiring', () => {
  it('packages the server as an image behind the flag, before the injections are wrapped in an output', () => {
    const web = stripComments(readFileSync(path.join(REPO_ROOT, 'infra/web.ts'), 'utf8')).replace(/\s+/g, ' ');
    const at = web.indexOf('transform: { server: args => {');
    expect(at, 'transform.server not found in infra/web.ts').toBeGreaterThan(-1);
    const body = balanced(web, at + 'transform: { server: args => '.length, '{', '}');
    const image = body.indexOf('if (!$dev && WEB_SERVER_IMAGE) packageServerAsImage(args);');
    const wrap = body.indexOf('args.injections = $output(');
    expect(image).toBeGreaterThan(-1);
    expect(image).toBeLessThan(wrap);
  });
});
