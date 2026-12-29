import { describe, expect, it } from 'vitest';
import { ToolExecutionResponseSchema } from './tools';

describe('ToolExecutionResponseSchema', () => {
  // The Next.js route drops fields the schema does not declare, so an undeclared one reaches nobody.
  it('keeps what the tool returned', () => {
    const response = { success: true, content: 'the result', executionTimeMs: 3, request_id: 'r1' };
    expect(ToolExecutionResponseSchema.parse(response)).toEqual(response);
  });
});
