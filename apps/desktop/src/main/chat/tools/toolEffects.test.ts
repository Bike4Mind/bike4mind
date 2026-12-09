import { describe, expect, it } from 'vitest';
import type { McpServerState } from '@shared/mcp';
import { reportedParts, shownParts } from '../permissions/decideInputs.testHelper';
import { sessionDelete } from './hostTools';
import { mcpRemoveServer } from './mcpTools';
import type { ToolContext } from './types';

const base: ToolContext = { roots: ['/project'], workingDirectory: '/project', signal: new AbortController().signal };

/** The effects a tool outside the shadow run's labelled sets reports, and that they read back the same. */
describe('effects reported by tools the shadow run does not reach', () => {
  it('reports a conversation delete as irreversible', async () => {
    // Only the I/O the prompt needs: the conversation's name.
    const context = { ...base, sessionId: 'current', host: { describeSession: async () => 'Old notes' } };
    const prompt = await sessionDelete.approval!({ session_ids: ['old'] }, context as unknown as ToolContext);
    expect(prompt.effects).toEqual(['irreversible']);
    expect(shownParts(reportedParts(prompt, 'session_delete'))).toEqual(['call write irreversible']);
  });

  it('reports removing an MCP server as irreversible', async () => {
    const server: McpServerState = {
      id: 'srv',
      name: 'files',
      transport: 'stdio',
      enabled: true,
      status: 'idle',
      command: 'uvx',
      args: ['files'],
      envKeys: [],
      headerKeys: [],
      tools: [],
    };
    // Only the I/O the prompt needs: looking the server up.
    const context = { ...base, mcp: { find: async () => server } };
    const prompt = await mcpRemoveServer.approval!({ server: 'files' }, context as unknown as ToolContext);
    expect(prompt.effects).toEqual(['irreversible']);
    expect(shownParts(reportedParts(prompt, 'mcp_remove_server'))).toEqual(['call write irreversible']);
  });
});
