import React from 'react';
import { describe, expect, it } from 'vitest';
import { render } from 'ink-testing-library';
import type { CliConfig } from '../storage';
import { McpViewer } from './McpViewer';

describe('McpViewer', () => {
  it('shows the URL of an HTTP server and the command of a stdio server', () => {
    const mcpServers: CliConfig['mcpServers'] = [
      { name: 'web', url: 'https://mcp.example.com/mcp', env: {}, enabled: true },
      { name: 'local', command: 'node', args: ['db.js'], env: {}, enabled: true },
    ];
    const { lastFrame, unmount } = render(<McpViewer config={{ mcpServers } as CliConfig} onClose={() => {}} />);
    const frame = lastFrame() ?? '';
    unmount();

    expect(frame).toContain('URL: https://mcp.example.com/mcp');
    expect(frame).toContain('Command: node db.js');
    expect(frame).not.toContain('(internal)');
  });
});
