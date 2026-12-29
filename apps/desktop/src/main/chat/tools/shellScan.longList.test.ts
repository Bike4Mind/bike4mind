import { afterEach, describe, expect, it, vi } from 'vitest';
import { Node } from 'web-tree-sitter';
import { scanShell } from './shellScan';

const READS = ['parent', 'type', 'text', 'children', 'namedChildren'] as const;

/** How many times a scan of `command` reads the syntax tree, which does not vary with the speed of the machine. */
async function treeReads(command: string): Promise<number> {
  const spies = READS.map(name => vi.spyOn(Node.prototype, name, 'get'));
  try {
    expect(await scanShell(command, '/tmp', ['/tmp'], 60_000)).not.toBeNull();
    return spies.reduce((total, spy) => total + spy.mock.calls.length, 0);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('a long command list', () => {
  it.each([
    ['plain commands', 'true && '],
    ['alternatives', 'true || '],
    ['quoted words', "echo 'a' && "],
    ['backtick substitutions', 'echo `pwd` && '],
    ['commands with their own redirect', 'true > /dev/null && '],
    ['comments between commands', 'true && # note\n'],
  ])('is read in proportion to its length: %s', async (_name, link) => {
    const short = await treeReads(link.repeat(50) + 'true');
    const long = await treeReads(link.repeat(200) + 'true');
    // Four times the commands take about four times the reads; a walk to the root from each took 7 to 12 times.
    expect(long / short).toBeLessThan(6);
  });
});
