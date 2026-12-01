import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const SRC_DIR = __dirname;
const REGISTRATION_MODULE = path.join(SRC_DIR, 'registerMongoosePlugins');
const COMPILES_DIRECTLY = /\bmongoose\.model\s*[<(]/;
const IMPORTS_MODEL_FN = /^import [^;]*\bmodel\b[^;]*from 'mongoose'/m;
const SIDE_EFFECT_IMPORT = /^import '([^']+)';$/gm;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name.startsWith('__') ? [] : sourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
  });
}

const importsRegistration = (file: string, text: string): boolean =>
  [...text.matchAll(SIDE_EFFECT_IMPORT)].some(
    ([, specifier]) => path.resolve(path.dirname(file), specifier) === REGISTRATION_MODULE
  );

describe('registerMongoosePlugins', () => {
  it('is imported by every source file that compiles a mongoose model', () => {
    const compilers = sourceFiles(SRC_DIR).filter(file => {
      const text = fs.readFileSync(file, 'utf-8');
      return COMPILES_DIRECTLY.test(text) || IMPORTS_MODEL_FN.test(text);
    });
    const missing = compilers
      .filter(file => !importsRegistration(file, fs.readFileSync(file, 'utf-8')))
      .map(file => path.relative(SRC_DIR, file));

    expect(compilers.length).toBeGreaterThan(300);
    expect(missing).toEqual([]);
  });
});
