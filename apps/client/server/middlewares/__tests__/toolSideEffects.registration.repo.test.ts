import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REGISTRATION_IMPORT =
  /^import '@bike4mind\/server-utils\/lib\/toolSideEffects\/registerContributedToolSideEffects';$/m;
const repoRoot = join(__dirname, '..', '..', '..', '..', '..');
const GATE_USE = /\b(classifyToolPermission\(|getToolSideEffects\(|new ServerSubagentOrchestrator\()/;

const GATE_DEFINITION = 'b4m-core/common/src/schemas/toolSideEffects.ts';

function trackedSources(dir: string): string[] {
  return execFileSync('git', ['ls-files', '-z', dir], { cwd: repoRoot, encoding: 'utf8' })
    .split('\0')
    .filter(f => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));
}

// Registration is per process, so the agent executor entrypoint registers for everything it runs,
// including the service modules below that build the subagent gate. generateAndSend.ts filters core
// tools only, at module load, so its process needs no import. A file here that is not
// listed is a new host: decide whether its process needs the import, then list it.
const KNOWN_GATE_FILES = [
  'apps/workers/src/queueHandlers/agentExecutor.ts',
  'apps/workers/src/queueHandlers/agentExecutorUtils/toolPermissions.ts',
  'b4m-core/services/src/agentProactiveMessagingService/generateAndSend.ts',
  'b4m-core/services/src/llm/agents/ServerSubagentOrchestrator.ts',
  'b4m-core/services/src/llm/tools/implementation/coordinateTask.ts',
  'b4m-core/services/src/llm/tools/implementation/delegateToAgent.ts',
];

describe('contributed tool side-effects registration', () => {
  it('is imported by the agent executor entrypoint', () => {
    expect(readFileSync(join(repoRoot, 'apps/workers/src/queueHandlers/agentExecutor.ts'), 'utf8')).toMatch(
      REGISTRATION_IMPORT
    );
  });

  it('knows every file that runs the permission gate or builds the subagent gate', () => {
    const found = ['apps', 'packages', 'b4m-core']
      .flatMap(trackedSources)
      .filter(f => f !== GATE_DEFINITION)
      .filter(f => GATE_USE.test(readFileSync(join(repoRoot, f), 'utf8')))
      .sort();
    expect(found).toEqual(KNOWN_GATE_FILES);
  });
});
