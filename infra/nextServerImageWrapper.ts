import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import path from 'node:path';

// The image runs this file instead of SST's server-index.mjs, which SST only writes into its zip.
// A distinct name keeps the copy SST appends to that zip from colliding with ours.
export const SERVER_IMAGE_HANDLER_FILE = 'server-image-index.mjs';

const HANDLER_FILE_EXTENSIONS = ['.js', '.mjs', '.cjs'] as const;

export type ServerHandlerWrapperInput = {
  /** The function's handler, e.g. `index.handler`. */
  handler: string;
  /** The extension the handler file has in the bundle, e.g. `.mjs`. */
  handlerFileExtension: string;
  injections: readonly string[];
  streaming: boolean;
};

/**
 * The wrapper module SST's buildHandlerWrapper (platform function.ts) writes as server-index.mjs, under
 * SERVER_IMAGE_HANDLER_FILE. Must stay in sync with that template: infra/__tests__/nextServerInit.test.ts
 * pins it against the installed SST platform source.
 */
export function serverHandlerWrapper({
  handler,
  handlerFileExtension,
  injections,
  streaming,
}: ServerHandlerWrapperInput): { fileName: string; content: string } {
  const parsed = path.posix.parse(handler);
  const handlerFunction = parsed.ext.replace(/^\./, '');
  const outer = injections.filter(item => item.startsWith('outer:')).map(item => item.substring('outer:'.length));
  const inner = injections.filter(item => !item.startsWith('outer:'));
  const importHandler = `  const { ${handlerFunction}: rawHandler} = await import("./${parsed.name}${handlerFileExtension}");`;
  const content = streaming
    ? [
        ...outer,
        'export const handler = awslambda.streamifyResponse(async (event, responseStream, context) => {',
        ...inner,
        importHandler,
        '  return rawHandler(event, responseStream, context);',
        '});',
      ]
    : [
        ...outer,
        'export const handler = async (event, context) => {',
        ...inner,
        importHandler,
        '  return rawHandler(event, context);',
        '};',
      ];
  return { fileName: path.posix.join(parsed.dir, SERVER_IMAGE_HANDLER_FILE), content: content.join('\n') };
}

/** The image's CMD: the wrapper's `handler` export, next to the original handler file. */
export function serverImageCommand(handler: string): string {
  const wrapperName = path.posix.parse(SERVER_IMAGE_HANDLER_FILE).name;
  return path.posix.join(path.posix.parse(handler).dir, `${wrapperName}.handler`);
}

/** The extension of `handler`'s file in `bundleDir`, as SST resolves it; throws when none exists. */
export function handlerFileExtension(bundleDir: string, handler: string): string {
  const parsed = path.posix.parse(handler);
  const found = HANDLER_FILE_EXTENSIONS.find(extension => {
    try {
      return statSync(path.join(bundleDir, parsed.dir, parsed.name + extension)).isFile();
    } catch {
      return false;
    }
  });
  if (!found) throw new Error(`Could not find handler file "${handler}" in ${bundleDir}`);
  return found;
}

/**
 * Copies `sourceDir` into an empty `targetDir` the way SST zips a function bundle (platform function.ts:
 * archiver lstat()s each glob match and stores a symlink as a link entry). So every symlink is recreated as
 * the same link, dangling ones included: Next's hashed externals under .next/node_modules can point outside
 * the bundle. Returns a sha256 over every copied path and its bytes or link target, so an unchanged bundle
 * maps to the same image tag.
 */
export function copyBundleForImage(sourceDir: string, targetDir: string): string {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  const hash = createHash('sha256');
  const copyDirectory = (relativeDir: string) => {
    const entries = readdirSync(path.join(sourceDir, relativeDir), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );
    for (const entry of entries) {
      const relativePath = path.join(relativeDir, entry.name);
      const sourcePath = path.join(sourceDir, relativePath);
      if (entry.isSymbolicLink()) {
        const linkTarget = readlinkSync(sourcePath);
        symlinkSync(linkTarget, path.join(targetDir, relativePath));
        hash.update(relativePath).update('\0->').update(linkTarget).update('\0');
      } else if (entry.isDirectory()) {
        mkdirSync(path.join(targetDir, relativePath), { recursive: true });
        copyDirectory(relativePath);
      } else if (entry.isFile()) {
        copyFileSync(sourcePath, path.join(targetDir, relativePath));
        hash.update(relativePath).update('\0').update(readFileSync(sourcePath)).update('\0');
      }
    }
  };
  copyDirectory('');
  return hash.digest('hex');
}
