import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

/**
 * Wiring guard for #95. The dispatch *behavior* is verified in
 * `resolveDispatchTools.test.ts`; this locks that the hook actually uses that
 * decision for the agent-executor dispatch, and that the unsupported-tool
 * refusal still runs first.
 *
 * Source-level assertions (not `renderHook`) match the sibling
 * `useSendMessage.hostCreate.test.ts`: the hook pulls in ~15 providers, so a
 * full render adds little over locking these invariants.
 */
describe('useSendMessage - briefcase toolsOverride on the orchestration path (#95)', () => {
  const source = readFileSync(resolve(__dirname, 'useSendMessage.ts'), 'utf8');

  it('derives the dispatch tool selection from resolveDispatchTools(toolsOverride, effectiveTools, agent whitelist)', () => {
    expect(source).toMatch(
      /const \{ enabledTools, enabledToolsAreAmbient \} = resolveDispatchTools\(\s*toolsOverride,\s*effectiveTools,\s*dispatchAgent\?\.allowedTools\s*\);/
    );
  });

  it('puts NO derived copy of admin config on the wire', () => {
    // The union of the user's picks and the org toolbelt happens server-side, in
    // `pickEffectiveEnabledTools`, against the profile the executor just resolved. The hook
    // used to read `orchestrationDefaults` to build that union here, which shipped a
    // client-derived copy of admin config that could drift from what the server resolves -
    // and made the client guess at org policy (unreadable setting, emptied `allowedTools`) to
    // decide whether its own copy was safe to send. Neither symbol may come back.
    expect(source).not.toMatch(/agentModeDefaultToolNames/);
    expect(source).not.toMatch(/agentModeDefaultTools/);
  });

  it('forwards the ambient marker alongside enabledTools', () => {
    // Without it the server cannot tell the user's ambient composer picks from a pinned
    // selection, so it would REPLACE the org's agent-mode toolbelt with the picks - stripping
    // `web_search` / `recharts` / `mermaid_chart` from every agentless run.
    expect(source).toMatch(/agentExecution\.start\(\{[\s\S]*?\benabledToolsAreAmbient\b[\s\S]*?\}\);/);
  });

  it('withholds the intent-classifier admin gate until the AUTHED settings fetch has landed', () => {
    // `orchestrationDefaults` is not `publicSafe`, yet `mergeIntoDefaults` seeds it with the
    // compiled-in schema default for the public query too - so it reads
    // `intentClassifier.enabled: true` before the authed fetch resolves, and an org that
    // explicitly disabled the classifier would still have it running during that window.
    expect(source).toMatch(/const intentClassifierAdminEnabled =\s*authedSettingsLoaded\s*&&\s*getSettingObject/);
  });

  it('assigns enabledTools inside the agent-executor branch and passes it to agentExecution.start', () => {
    const branchIdx = source.indexOf("routeTarget === 'agent_executor'");
    const enabledToolsIdx = source.indexOf('const { enabledTools, enabledToolsAreAmbient } =');
    const startIdx = source.indexOf('agentExecution.start(');
    expect(branchIdx).toBeGreaterThan(-1);
    expect(enabledToolsIdx).toBeGreaterThan(branchIdx);
    expect(startIdx).toBeGreaterThan(enabledToolsIdx);
    expect(source).toMatch(/agentExecution\.start\(\{[\s\S]*?\benabledTools\b[\s\S]*?\}\);/);
  });

  it('keeps the unsupported-tool refusal ahead of the orchestration branch (refusal still applies)', () => {
    // The refusal runs before routing, so the agent-executor branch needs none
    // of its own. This ordering is load-bearing.
    const refusedIdx = source.indexOf('if (refused)');
    const branchIdx = source.indexOf("routeTarget === 'agent_executor'");
    expect(refusedIdx).toBeGreaterThan(-1);
    expect(branchIdx).toBeGreaterThan(-1);
    expect(refusedIdx).toBeLessThan(branchIdx);
  });
});

/**
 * `forceAgent` (a programmatic launch that must run on the agent executor, e.g. Productions
 * "Direct") has to route to `agent_executor` with the user's agent toggle and personal Agent Mode
 * OFF, but only while the org-wide EnableAgentMode switch is on. Source-level for the same reason as above: the hook
 * consumes ~15 providers, so these lock the routing expression rather than render it.
 */
describe('useSendMessage - forceAgent routes to the agent executor', () => {
  const source = readFileSync(resolve(__dirname, 'useSendMessage.ts'), 'utf8');
  const normalized = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/\s+/g, ' ');

  it('declares forceAgent as a send option', () => {
    expect(normalized).toMatch(/forceAgent\?: boolean;/);
  });

  it('forces the agent override when forceAgent is set, independent of the toggle', () => {
    expect(normalized).toMatch(
      /const userOverride: 'force_agent' \| undefined = agentToggleActive \|\| agentDefaultOn \|\| classifierUpgraded \|\| \(agentModeAdminEnabled && options\?\.forceAgent === true\) \|\| directedSession \? 'force_agent' : undefined;/
    );
  });

  it('gates Direct on the org-wide switch only, not the personal Agent Mode toggle', () => {
    expect(normalized).toMatch(/const agentModeAdminEnabled = isAdminFeatureEnabled\('EnableAgentMode'\);/);
  });

  it('never reads forceAgent outside the Agent Mode admin gate, so a disabled feature never dispatches', () => {
    expect(normalized).not.toMatch(/(?<!agentModeAdminEnabled && )options\?\.forceAgent/);
  });

  it('keeps a directed notebook (Studio Direct) in agent mode with the director tools, slash commands excepted', () => {
    expect(normalized).toMatch(
      /const directedSession = agentModeAdminEnabled && productionsFlagOn && !isRealSlashCommand && Boolean\(sessionToSend\?\.productionCompositionId\);/
    );
    expect(normalized).toMatch(
      /const toolsOverride = options\?\.toolsOverride \?\? \(directedSession \? \[\.\.\.DIRECTOR_TOOLS\] : undefined\);/
    );
    expect(normalized).toMatch(
      /const productionsFlagOn = studioFeatureSettingKeys\('productions'\)\.every\(isAdminFeatureEnabled\);/
    );
    // The send-scoped override is the only one any route reads, so a directed turn cannot skip it.
    expect(normalized).not.toMatch(/options\?\.toolsOverride(?! \?\? \(directedSession)/);
  });

  it('sends the launch productionCompositionId with the agent start so the server marks the session', () => {
    expect(normalized).toMatch(
      /agentExecution\.start\(\{[^;]*\.\.\.\(options\?\.productionCompositionId \? \{ productionCompositionId: options\.productionCompositionId \} : \{\}\),/
    );
  });

  it('hands userOverride to routeQuery and dispatches the agent branch through agentExecution.start', () => {
    expect(normalized).toMatch(/routeQuery\(\{[^}]*\buserOverride,/);
    expect(source.indexOf("routeTarget === 'agent_executor'")).toBeLessThan(source.indexOf('agentExecution.start('));
  });
});

/**
 * Per-send system context (a programmatic launch's `systemContext`). Same source-level approach
 * as above. The behaviour on each wire is covered where it is built: `LLMCommand.payload.test.ts`
 * (chat route) and `agentExecute.test.ts` / `startAgentExecution.test.ts` (agent route).
 */
describe('useSendMessage - per-send systemContext reaches both routes', () => {
  const source = readFileSync(resolve(__dirname, 'useSendMessage.ts'), 'utf8');

  // One call, from its opener to the first `});` after it. Bounding the slice is the point: an
  // unbounded lazy regex would let a call missing its spread match on the NEXT call's spread.
  const callSlice = (opener: string): string => {
    const start = source.indexOf(opener);
    expect(start, `${opener} not found in useSendMessage.ts`).toBeGreaterThan(-1);
    const end = source.indexOf('});', start);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
  };

  it('resolves it once via resolveSystemContext and builds the field only when set', () => {
    expect(source).toMatch(/const resolvedSystemContext = resolveSystemContext\(options\?\.systemContext\);/);
    expect(source).toMatch(/const systemContextField = systemContext \? \{ systemContext \} : \{\};/);
  });

  it('refuses an over-cap value through onRefused before any dispatch', () => {
    const refusalStart = source.indexOf("if (resolvedSystemContext.kind === 'tooLong') {");
    expect(refusalStart).toBeGreaterThan(-1);
    // Brace-match the `if` block itself, so a `return;` elsewhere in the file cannot satisfy it.
    let depth = 0;
    let refusalEnd = -1;
    for (let index = source.indexOf('{', refusalStart); index < source.length; index++) {
      if (source[index] === '{') depth++;
      if (source[index] === '}' && --depth === 0) {
        refusalEnd = index;
        break;
      }
    }
    expect(refusalEnd).toBeGreaterThan(refusalStart);
    const refusal = source.slice(refusalStart, refusalEnd);
    expect(refusal).toContain('toast.error(');
    expect(refusal).toContain('setSubmitting(false);');
    expect(refusal).toMatch(/options\?\.onRefused\?\.\(\);\s*return;\s*$/);
    // Ahead of the host hand-off and every dispatch.
    expect(refusalStart).toBeLessThan(source.indexOf('useSessionRouter.getState().hostCreateSession'));
    expect(refusalStart).toBeLessThan(source.indexOf('dispatchSend(commandHandlers, imageSendMode, {'));
  });

  it.each(['dispatchSend(commandHandlers, imageSendMode, {', 'handleLLMCommand({', 'agentExecution.start({'])(
    'spreads it into %s',
    opener => {
      const slice = callSlice(opener);
      expect(slice).toContain('...systemContextField,');
      // A later `systemContext: undefined,` would erase the spread at runtime.
      expect(slice).not.toMatch(/\bsystemContext\s*:/);
    }
  );

  it('never folds it into the prompt text the bubble shows', () => {
    expect(source).not.toMatch(/prompt\s*[+=].*systemContext/);
  });
});
