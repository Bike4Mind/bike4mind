import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const REGISTRATION_IMPORT =
  /^import '@bike4mind\/server-utils\/lib\/toolSideEffects\/registerContributedToolSideEffects';$/m;
const repoRoot = join(__dirname, '..', '..', '..', '..', '..');
const GATE_USE =
  /\b(classifyToolPermission|getToolSideEffects|ServerSubagentOrchestrator|generateAndSendProactiveMessage)\b/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(f => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.includes('node_modules'))
    .map(f => join(dir, f));
}

describe('contributed tool side-effects registration', () => {
  it('is imported by the workers entrypoints that run the permission gate', () => {
    for (const rel of ['queueHandlers/agentExecutor.ts', 'queueHandlers/agentProactiveMessage.ts']) {
      expect(readFileSync(join(repoRoot, 'apps/workers/src', rel), 'utf8')).toMatch(REGISTRATION_IMPORT);
    }
  });

  it('leaves no workers or client module constructing the gate without a registered host', () => {
    const constructors = [join(repoRoot, 'apps/workers/src'), join(repoRoot, 'apps/client/server')]
      .flatMap(sourceFiles)
      .filter(f => /new ServerSubagentOrchestrator\(|generateAndSendProactiveMessage\(/.test(readFileSync(f, 'utf8')))
      .filter(f => GATE_USE.test(readFileSync(f, 'utf8')));
    const missing = constructors.filter(f => !REGISTRATION_IMPORT.test(readFileSync(f, 'utf8')));
    expect(missing.map(f => relative(repoRoot, f))).toEqual([]);
  });
});
