import { describe, expect, it } from 'vitest';
import type { Node } from 'web-tree-sitter';
import { parseBash } from './bashParser';
import { ancestorsOf, parentOf } from './syntaxAncestry';

function everyNode(node: Node): Node[] {
  return [node, ...node.children.flatMap(child => (child ? everyNode(child) : []))];
}

function parentChain(node: Node): number[] {
  const ids: number[] = [];
  for (let up = node.parent; up !== null; up = up.parent) ids.push(up.id);
  return ids;
}

describe('syntax ancestry', () => {
  it.each([
    'true',
    'a && b || c; d | e &',
    'a > f && b 2>&1 > g # note',
    'x=$(cd "$d" && echo `pwd`) && for f in a b; do cat <(sort $f) > "$f.txt"; done',
    'f() { [[ -f a && ! -d b ]] || (exit 1); }; if ! f; then echo $((1 + 2)); fi',
    'cat <<EOF | sort\n$(date) ${x:-y}\nEOF\ncase $a in b) c ;; esac',
  ])('names the parents tree-sitter does: %s', async command => {
    const tree = await parseBash(command);
    if (!tree) throw new Error('the script did not parse');
    try {
      for (const node of everyNode(tree.rootNode)) {
        expect(parentOf(node)?.id).toBe(node.parent?.id);
        const above = [...ancestorsOf(node)];
        expect(above.map(({ node: up }) => up.id)).toEqual(parentChain(node));
        expect(above.map(({ type }) => type)).toEqual(above.map(({ node: up }) => up.type));
      }
    } finally {
      tree.delete();
    }
  });
});
