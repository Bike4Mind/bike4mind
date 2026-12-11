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
 * `ChatMessage.typedText` is what lets a named signed-in site open without a card. This test enforces that only
 * the composer build in ChatService sets it on a stored message: no mapper, store write or other caller of
 * send may, and the host's turn/send handler is the one place that forwards it into a send.
 */
describe('typedText', () => {
  const sets = (file: string) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(line => /[{,]\s*typedText\s*(?::|,|\})/.test(line));
  const files = [...sourceFiles(SOURCE_ROOT)];

  it('is set on a stored message in one place only', () => {
    const setters = files.filter(file => /[\\/]main[\\/]/.test(file) && sets(file).length > 0);
    expect(setters.map(file => file.slice(SOURCE_ROOT.length))).toEqual([join('/main', 'chat', 'ChatService.ts')]);
    expect(sets(setters[0])).toHaveLength(1);
  });

  it('is forwarded into a send by the host turn/send handler alone', () => {
    const forwarders = files.filter(file => /[\\/]host[\\/]/.test(file) && sets(file).length > 0);
    expect(forwarders.map(file => file.slice(SOURCE_ROOT.length))).toEqual([join('/host', 'HostRuntime.ts')]);
  });
});
