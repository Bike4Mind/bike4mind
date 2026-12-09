import { describe, expect, it } from 'vitest';
import { AUTO_ADDED_TOOL_SCHEMA_CHARS } from '@bike4mind/common';
import type { ToolContext } from './tools/base/types';
import { navigateViewTool } from './tools/implementation/navigateView';
import { currentModelDetailsTool } from './tools/implementation/currentModelDetails';

describe('AUTO_ADDED_TOOL_SCHEMA_CHARS', () => {
  it('covers the tool schemas every in-app turn carries, serialized as the admission hold counts them', () => {
    const serialized = [navigateViewTool, currentModelDetailsTool]
      .map(tool => tool.implementation({} as ToolContext, undefined).toolSchema)
      .map(schema =>
        JSON.stringify({ name: schema.name, description: schema.description, input_schema: schema.parameters })
      )
      .join('');

    expect(serialized.length).toBeLessThanOrEqual(AUTO_ADDED_TOOL_SCHEMA_CHARS);
  });
});
