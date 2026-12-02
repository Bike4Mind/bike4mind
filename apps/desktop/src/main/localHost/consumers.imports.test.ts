import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const MAIN = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(MAIN, '..');

/**
 * Main's own consumers of session state. They read this computer's sessions only through the local
 * host connection (LocalSessions), so they behave the same with the host in this process or in the
 * local daemon; reaching the chat service or its stores directly would read the wrong process once
 * the daemon holds the sessions.
 */
const CONSUMERS = ['watch', 'attention', 'fleet', 'orchestrateMini', 'usage', 'localHost'];

/** The in-process host and its stores; anything under these is off limits to a consumer. */
const FORBIDDEN = ['main/chat/index.ts', 'main/chat/ChatService.ts', 'main/chat/SessionStore.ts', 'host/'];

const IMPORT = /(?:import|export)\s+(type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function sourcesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === '__fixtures__' ? [] : sourcesIn(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** A relative or `@shared` specifier as a file under src; null for a package. */
function resolveSpecifier(from: string, specifier: string): string | null {
  const base = specifier.startsWith('@shared/')
    ? join(SRC, 'shared', specifier.slice('@shared/'.length))
    : specifier.startsWith('.')
      ? resolve(dirname(from), specifier.replace(/\?.*$/, ''))
      : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (/\.tsx?$/.test(candidate) && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Every source file `entry` reaches: all of its own imports, type-only ones included (depending on
 * the chat service's types is depending on it), then only value imports beyond, since a type
 * import elsewhere loads nothing.
 */
function reachable(entry: string): Map<string, string> {
  const seen = new Map<string, string>([[entry, entry]]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    for (const match of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      if (match[1] && file !== entry) continue;
      const target = resolveSpecifier(file, match[2] ?? match[3] ?? '');
      if (!target || seen.has(target)) continue;
      seen.set(target, file);
      queue.push(target);
    }
  }
  return seen;
}

const isForbidden = (file: string) => {
  const path = relative(SRC, file);
  return FORBIDDEN.some(rule => (rule.endsWith('/') ? path.startsWith(rule) : path === rule));
};

describe("main's session consumers", () => {
  const entries = CONSUMERS.flatMap(directory => sourcesIn(join(MAIN, directory)));

  it('finds the modules it checks', () => {
    expect(entries.map(file => relative(MAIN, file))).toEqual(
      expect.arrayContaining(['watch/index.ts', 'attention/index.ts', 'fleet/index.ts', 'localHost/index.ts'])
    );
  });

  it.each(entries.map(file => [relative(MAIN, file), file]))(
    '%s reaches neither the chat service nor its stores',
    (_name, entry) => {
      const graph = reachable(entry);
      const offending = [...graph.keys()].filter(isForbidden).map(file => {
        const chain = [relative(SRC, file)];
        for (let at = graph.get(file); at && at !== entry; at = graph.get(at)) chain.unshift(relative(SRC, at));
        return chain.join(' -> ');
      });
      expect(offending).toEqual([]);
    }
  );

  const fixture = (name: string) => join(MAIN, 'localHost', '__fixtures__', 'importGuard', `${name}.ts`);
  const forbiddenIn = (entry: string) =>
    [...reachable(entry).keys()].filter(isForbidden).map(file => relative(SRC, file));

  it("catches a consumer's own type import of the chat service", () => {
    expect(forbiddenIn(fixture('typeOnly'))).toContain('main/chat/ChatService.ts');
  });

  it('catches the chat service reached through a value import of another module', () => {
    expect(forbiddenIn(fixture('throughRelay'))).toContain('main/chat/ChatService.ts');
  });
});
