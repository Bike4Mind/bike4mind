// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../../../..');

// Temporary sessions (b4m-core/common/src/sessionRetention.ts) must never reach memory, indexing,
// export, share or publish. Listing queries are filtered by temporarySessionPlugin, but a door that
// opens ONE session by id gets it back, so each such door needs its own guard. Every entry point the
// scan finds is listed below with the guard it calls or why it needs none, so a new entry point fails
// this test until it is classified.
type Rule = { path?: RegExp; content: RegExp };
const RULES: Record<string, Rule> = {
  memoryWrite: { content: /\b(?:Memento|mementoRepository)\.(?:create|insertMany|bulkWrite|createMany)\(/ },
  publishFromSession: {
    path: /^apps\/client\/(?:pages\/api\/publish\/|pages\/api\/v1\/artifacts\/|server\/services\/publish\/|server\/artifacts\/)/,
    content: /\bsessionId\b/,
  },
  exportOrDownload: {
    path: /^apps\/(?:client\/pages\/api|workers\/src)\/.*(?:export|download|Export|Download)/,
    content: /\b(?:sessionRepository|Session|questRepository|Quest)\b/,
  },
};

const GUARDS = [
  'assertSessionNotTemporary',
  'isTemporarySession',
  'anyTemporarySession',
  'assertNoTemporarySession',
  'mementoRequestForSession',
] as const;
type Guard = (typeof GUARDS)[number];
type Classification = { guard: Guard } | { reason: string };

const NOT_SESSION_CONTENT = { reason: 'does not move notebook content' };
const LISTING = { reason: 'reads sessions through a listing query, which temporarySessionPlugin filters' };
const READ_ONLY_POLICY = { reason: 'read-only publish-policy lookup; publishes nothing' };

const SITES: Record<string, Classification> = {
  'apps/client/pages/api/mementos/create-batch.ts': { guard: 'anyTemporarySession' },
  'apps/client/pages/api/mementos/create.ts': { guard: 'anyTemporarySession' },
  'apps/workers/src/events/createMemento.ts': { guard: 'isTemporarySession' },
  // Both finalize doors (legacy /api/publish/artifact/finalize and v1 uploads/{draft_id}/finalize) run finalizeBundle.
  'apps/client/server/services/publish/publishBundle.ts': { guard: 'anyTemporarySession' },
  'apps/client/server/services/publish/exploreSuggestions.ts': { guard: 'anyTemporarySession' },
  'apps/client/pages/api/publish/reply.ts': { guard: 'anyTemporarySession' },
  'apps/client/pages/api/publish/policy.ts': READ_ONLY_POLICY,
  'apps/client/server/services/publish/organizationPolicy.ts': READ_ONLY_POLICY,
  'apps/client/server/services/publish/executeMcpConfirmation.ts': {
    reason: 'replays a confirmed notebook delete by id; reads no session content',
  },
  'apps/client/server/services/publish/agentRunConfirmation.ts': {
    reason: 'checks the owner holds the notebook an agent run is held for; moves no content',
  },
  'apps/client/server/services/publish/sessionDeleteConfirmation.ts': {
    reason: "freezes a notebook delete by id; stores only its title, in the owner's own confirmation",
  },
  'apps/client/server/services/publish/settlePublication.ts': {
    reason: 'records a publication the guarded publish route already admitted',
  },
  'apps/client/server/artifacts/publishStoredArtifactHelpers.ts': { guard: 'assertNoTemporarySession' },
  'apps/client/server/artifacts/toPublicArtifact.ts': NOT_SESSION_CONTENT,
  'apps/client/pages/api/v1/artifacts/index.ts': {
    reason: 'artifact listing; publishing goes through publishStoredArtifactHelpers',
  },
  'apps/client/pages/api/notebooks/download.ts': { guard: 'isTemporarySession' },
  'apps/client/pages/api/notebooks/export.ts': LISTING,
  'apps/client/pages/api/sessions/download.ts': LISTING,
  'apps/workers/src/queueHandlers/accountDataExport.ts': LISTING,
  'apps/workers/src/queueHandlers/questExport.ts': {
    reason: 'drops quests whose session filterReadableQuests cannot list, which excludes temporary sessions',
  },
  'apps/workers/src/selfhost/questExportQueue.ts': NOT_SESSION_CONTENT,
  'apps/client/pages/api/mcp/download-attachment.ts': {
    reason: 'returns one attachment to its own session; download stays allowed, like Copy',
  },
  'apps/client/pages/api/admin/context-telemetry/export.ts': {
    reason: 'anonymized context telemetry, no notebook content',
  },
  'apps/client/pages/api/admin/users/[userId]/credit-ledger-export.ts': NOT_SESSION_CONTENT,
};

// Doors found by name rather than by scan: each opens one session by id and copies, moves, shares,
// indexes or remembers it.
const FIXED_DOORS: Record<string, Guard> = {
  'b4m-core/services/src/sessionService/clone.ts': 'assertSessionNotTemporary',
  'b4m-core/services/src/sessionService/fork.ts': 'assertSessionNotTemporary',
  'b4m-core/services/src/sessionService/snip.ts': 'assertSessionNotTemporary',
  'b4m-core/services/src/sessionService/move.ts': 'assertSessionNotTemporary',
  'b4m-core/services/src/sharingService/create.ts': 'assertSessionNotTemporary',
  'b4m-core/services/src/sharingService/updateDocumentSharing.ts': 'assertSessionNotTemporary',
  'b4m-core/services/src/llm/ChatCompletionProcess.ts': 'mementoRequestForSession',
  'apps/workers/src/events/spider.ts': 'isTemporarySession',
  'apps/workers/src/events/notebookCuration.ts': 'isTemporarySession',
  'apps/client/pages/api/agents/create-from-context.ts': 'assertSessionNotTemporary',
  'apps/client/pages/api/v1/agents/from-context.ts': 'assertSessionNotTemporary',
};

const FIX_HINT =
  'A new memory, publish or export entry point reads session content. Call one of ' +
  `${GUARDS.join(', ')} before it moves the content, then list the file in SITES.`;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n');
}

const read = (path: string) => stripComments(readFileSync(resolve(REPO_ROOT, path), 'utf8'));

// git ls-files, not an fs walk: tracked sources only (no dist/, node_modules), across the monorepo.
function scanSites(): { path: string; rule: string }[] {
  const files = execFileSync('git', ['ls-files', '--', '*.ts', '*.tsx'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\n')
    .filter(path => path && !/\.test\.tsx?$/.test(path) && !path.includes('/__tests__/'));
  return files.flatMap(path => {
    const rules = Object.entries(RULES).filter(([, rule]) => !rule.path || rule.path.test(path));
    if (rules.length === 0) return [];
    const source = read(path);
    return rules.filter(([, rule]) => rule.content.test(source)).map(([rule]) => ({ path, rule }));
  });
}

describe('temporary sessions are guarded at every memory, publish and export entry point', () => {
  const scanned = scanSites();
  const found = [...new Set(scanned.map(site => site.path))].sort();

  it.each(Object.keys(RULES))('the %s scan finds sites (it is not vacuous)', rule => {
    expect(scanned.some(site => site.rule === rule)).toBe(true);
  });

  it('every entry point is classified', () => {
    expect(
      found.filter(path => !(path in SITES)),
      FIX_HINT
    ).toEqual([]);
  });

  it('every classification still has an entry point', () => {
    expect(
      Object.keys(SITES).filter(path => !found.includes(path)),
      'drop the stale entry from SITES'
    ).toEqual([]);
  });

  it.each(Object.entries(SITES).filter(([, c]) => 'guard' in c))('%s calls its guard', (path, classification) => {
    if (!('guard' in classification)) return;
    expect(read(path)).toMatch(new RegExp(`\\b${classification.guard}\\(`));
  });

  it.each(Object.entries(FIXED_DOORS))('%s calls %s', (path, guard) => {
    expect(read(path)).toMatch(new RegExp(`\\b${guard}\\(`));
  });

  it('the Session model applies the fail-closed plugin', () => {
    expect(read('packages/database/src/models/auth/SessionModel.ts')).toMatch(
      /SessionSchema\.plugin\(temporarySessionPlugin\)/
    );
  });
});
