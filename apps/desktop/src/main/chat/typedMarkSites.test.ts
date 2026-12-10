import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SOURCE_ROOT = join(__dirname, '..', '..');

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap(name => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/**
 * The `typed` mark is what lets a named signed-in site open without a card, so it must come from exactly one
 * place: the user-message build in ChatService.acceptTurn. A new source of user-role messages (a mapper, a
 * store write, another caller of send) that set it would let text nobody typed here name a site.
 */
describe('the typed mark', () => {
  it('is set in one place only', () => {
    const setters = sourceFiles(SOURCE_ROOT).flatMap(file =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          /\btyped:\s*true\b/.test(line) ? [`${file.slice(SOURCE_ROOT.length)}:${index + 1}`] : []
        )
    );
    expect(setters).toHaveLength(1);
    expect(setters[0]).toContain('ChatService.ts');
  });

  it('is requested by the composer handler alone', () => {
    const callers = sourceFiles(SOURCE_ROOT).filter(file => /fromComposer:\s*true/.test(readFileSync(file, 'utf8')));
    expect(callers.map(file => file.slice(SOURCE_ROOT.length))).toEqual([join('/host', 'HostRuntime.ts')]);
  });
});
