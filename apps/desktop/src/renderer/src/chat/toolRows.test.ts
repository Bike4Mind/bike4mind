import { describe, expect, it } from 'vitest';
import type { ChatToolCall, ChatToolStatus } from '@shared/chat';
import { activityPhrase, askPhrase, cleanCommand, requestPhrase } from '@shared/toolPhrases';
import { activePhrase, groupToolCalls, toolRowLabel } from './toolRows';

function call(
  id: string,
  name: string,
  input: Record<string, unknown> = {},
  status: ChatToolStatus = 'done'
): ChatToolCall {
  return { id, name, input, status };
}

describe('toolRowLabel phrases', () => {
  it('names the skill that was used', () => {
    expect(toolRowLabel(call('1', 'skill', { skill: 'my-create-pr' }))).toBe('Used the my-create-pr skill');
    expect(toolRowLabel(call('2', 'skill', { skill: '/review' }))).toBe('Used the review skill');
    expect(toolRowLabel(call('3', 'skill', { skill: 'review' }, 'error'))).toBe('Failed to use the review skill');
    expect(toolRowLabel(call('4', 'skill', { skill: 'a$&b' }))).toBe('Used the a$&b skill');
  });

  it('speaks about deferred tool loading and engine tools', () => {
    expect(toolRowLabel(call('1', 'ToolSearch', { query: 'select:Read' }))).toBe('Loaded tools');
    expect(toolRowLabel(call('2', 'Task', { description: 'Find the bug' }))).toBe('Started an agent: Find the bug');
  });

  it('covers the browser, app, simulator, model and host tools', () => {
    expect(toolRowLabel(call('1', 'browser_navigate', {}))).toBe('Opened a page');
    expect(toolRowLabel(call('2', 'browser_click', { ref: '12' }))).toBe('Clicked in the browser');
    expect(toolRowLabel(call('3', 'app_launch', { command: 'pnpm dev' }))).toBe('Launched an app');
    expect(toolRowLabel(call('4', 'simulator_boot', {}))).toBe('Booted a simulator');
    expect(toolRowLabel(call('5', 'model_screenshot', {}))).toBe('Rendered the 3D model');
    expect(toolRowLabel(call('6', 'save_generated_image', { path: 'refs/a.png' }))).toBe('Saved refs/a.png');
    expect(toolRowLabel(call('7', 'quest_complete', {}))).toBe('Marked the job finished');
    expect(toolRowLabel(call('8', 'loop', {}))).toBe('Updated the loop');
  });

  it('names an MCP tool by its server and tool in words', () => {
    expect(toolRowLabel(call('1', 'mcp__slack_conversations_history', { channel_id: 'C1' }))).toBe(
      'Used Slack: conversations history'
    );
    expect(toolRowLabel(call('2', 'mcp__slack__users_search', {}))).toBe('Used Slack: users search');
  });

  it('never prints a snake_case identifier for an unknown tool', () => {
    expect(toolRowLabel(call('1', 'some_tool', {}))).toBe('Used some tool');
    expect(toolRowLabel(call('2', 'someTool', { path: 'a.ts' }))).toBe('Used some tool: a.ts');
    expect(activePhrase('some_tool')).toBe('Using some tool...');
    const [group] = groupToolCalls([call('1', 'bash_execute', { command: 'ls' }), call('2', 'some_tool')]);
    expect(group.label).toBe('Ran ls, used some tool');
  });
});

describe('command rows', () => {
  it('uses the agent description when the call carries one', () => {
    const ran = call('1', 'bash_execute', { command: 'git diff --stat', description: 'Lists the changed files' });
    expect(toolRowLabel(ran)).toBe('Ran: Lists the changed files');
    expect(toolRowLabel({ ...ran, status: 'denied' })).toBe('Did not run: Lists the changed files');
    expect(toolRowLabel(call('2', 'bash_background', { command: 'pnpm dev', description: 'Starts the server' }))).toBe(
      'Started: Starts the server'
    );
  });

  it('falls back to a cleaned, shortened command', () => {
    expect(toolRowLabel(call('1', 'bash_execute', { command: 'cd /repo/apps && FOO=1 pnpm test --filter api' }))).toBe(
      'Ran pnpm test'
    );
    expect(toolRowLabel(call('2', 'bash_execute', { command: 'ls -la' }))).toBe('Ran ls');
    const moved = call('3', 'bash_execute', { command: 'pnpm build', description: 'Builds the app' }, 'moved');
    expect(toolRowLabel(moved)).toBe('Moved pnpm build to the background');
  });

  it('cleans a command down to its program and subcommand', () => {
    expect(cleanCommand('cd "/a b" && cd sub; NODE_ENV=test /usr/bin/git status --short')).toBe('git status');
    expect(cleanCommand('VITEST_MAX_WORKERS=25% pnpm exec vitest run')).toBe('pnpm exec');
    expect(cleanCommand('rm -rf build')).toBe('rm');
    expect(cleanCommand('')).toBe('');
  });
});

describe('scene phrases', () => {
  it('words live activity in the present tense', () => {
    expect(activityPhrase('bash_execute', 'cd x && pnpm test --filter api')).toBe('Running pnpm test');
    expect(activityPhrase('file_edit', 'a.ts')).toBe('Editing a.ts');
    expect(activityPhrase('skill', 'review')).toBe('Using the review skill');
    expect(activityPhrase('browser_click', '')).toBe('Clicking in the browser');
  });

  it('words what an agent at the gate wants', () => {
    expect(askPhrase('bash_execute')).toBe('wants to run a command');
    expect(askPhrase('browser_navigate')).toBe('wants to use the browser');
    expect(askPhrase('file_write')).toBe('wants to write a file');
    expect(askPhrase('mcp__slack_conversations_add_message')).toBe('wants to use Slack: conversations add message');
  });

  it('keeps an approval request whole', () => {
    expect(requestPhrase('bash_execute', '$ pnpm test --filter api')).toBe('Run pnpm test --filter api');
    expect(requestPhrase('web_fetch', '')).toBe('Read a web page');
  });
});
