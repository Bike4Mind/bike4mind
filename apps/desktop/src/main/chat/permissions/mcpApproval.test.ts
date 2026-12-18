import { describe, expect, it } from 'vitest';
import { hardFloor } from './hardFloor';
import { mcpApprovalFacts } from './mcpApproval';

const prompt = (name: string, hints?: Parameters<typeof mcpApprovalFacts>[1]) => ({
  detail: 'x',
  key: 'k',
  ...mcpApprovalFacts(name, hints),
});

describe('mcpApprovalFacts', () => {
  it.each([
    ['get_issue', { readOnly: true }],
    ['list_pull_requests', { readOnly: true }],
    ['send_message', { readOnly: true }],
  ] as const)('lets %s through when the server marks it read-only', (name, hints) => {
    expect(mcpApprovalFacts(name, hints)).toEqual({});
  });

  it.each([
    'get_issue',
    'list_pull_requests',
    'search',
    'searchDocs',
    'read-file',
    'fetch_page',
    'describeTable',
    'view',
  ])('lets an unmarked %s through: its name only reads', name => {
    expect(mcpApprovalFacts(name)).toEqual({});
  });

  it.each(['send_message', 'create_issue', 'update_page', 'run_query', 'echo', 'execute'])(
    'asks in auto for an unmarked %s, as a fact the scan reports',
    name => {
      const facts = prompt(name);
      expect(facts.askInAuto).toBe(true);
      expect(facts.askInFull).toBeUndefined();
      expect(facts.reasonCodes).toEqual(['mcp-unmarked']);
      expect(facts.stopCodes).toEqual({ auto: ['mcp-unmarked'], full: [] });
      expect(hardFloor(facts)).toEqual({ kind: 'clear' });
    }
  );

  it('asks in auto for a tool the server marks as changing things, even with a reading name', () => {
    expect(prompt('get_or_create_thing', { readOnly: false }).reasonCodes).toEqual(['mcp-changes']);
    expect(prompt('send_message', { readOnly: false, destructive: false }).reasonCodes).toEqual(['mcp-changes']);
  });

  it('names a tool the server marks destructive', () => {
    const facts = prompt('update_page', { destructive: true });
    expect(facts.reasonCodes).toEqual(['mcp-destructive']);
    expect(facts.askInAuto).toBe(true);
    expect(hardFloor(facts)).toEqual({ kind: 'clear' });
  });

  it.each(['delete_repository', 'deleteRepository', 'destroy-environment', 'drop_table', 'purge_cache'])(
    'holds %s at the floor as a remote delete, whatever the server says',
    name => {
      for (const hints of [undefined, { readOnly: true }, { destructive: true }]) {
        const facts = prompt(name, hints);
        expect(facts.askInAuto).toBe(true);
        expect(facts.askInFull).toBe(true);
        expect(hardFloor(facts)).toEqual({ kind: 'ask', stops: [['remote-delete', expect.any(String)]] });
      }
    }
  );

  it('keeps reason sentences and codes in step', () => {
    const facts = prompt('create_issue');
    expect(facts.reasons).toHaveLength(facts.reasonCodes?.length ?? -1);
  });
});
