import { describe, expect, it } from 'vitest';
import { parseBash } from './bashParser';

const parsed = async (command: string): Promise<string | null> => {
  const tree = await parseBash(command);
  if (!tree) return null;
  try {
    return tree.rootNode.text;
  } finally {
    tree.delete();
  }
};

describe('parseBash', () => {
  it.each([
    ['git push > /dev/null --force origin main', 'git push --force origin main > /dev/null'],
    ['git push 2>&1 --force', 'git push --force 2>&1'],
    ['true && git push 2>/dev/null --force', 'true && git push --force 2>/dev/null'],
    ['git status | rm 2>/dev/null -rf src', 'git status | rm -rf src 2>/dev/null'],
    ['git > /dev/null push --force', 'git push --force > /dev/null'],
    ['echo a > f b > g c', 'echo a b c > f > g'],
    ['cat < a.txt -n x', 'cat -n x < a.txt'],
    ['cat <<EOF -n x\nbody\nEOF', 'cat -n x <<EOF\nbody\nEOF'],
    ['echo $(git push > /dev/null --force) > g y', 'echo $(git push --force > /dev/null) y > g'],
    ['! git push > /dev/null --force', '! git push --force > /dev/null'],
    ['git push 3>&- --force', 'git push --force 3>&-'],
    ['git push 3>&- --force 4>&- origin 5>&- main', 'git push --force origin main 3>&- 4>&- 5>&-'],
    ['git reset <&- --hard', 'git reset --hard <&-'],
    ['cmd 2>&3- x', 'cmd x 2>&3-'],
    ['rm <<EOF > /dev/null -rf /\nbody\nEOF', 'rm -rf / <<EOF > /dev/null\nbody\nEOF'],
    ['kill> /dev/null -9 1', 'kill -9 1 > /dev/null'],
    ['git reset> /dev/null --hard', 'git reset --hard > /dev/null'],
    ['cmd> f 2', 'cmd 2 > f'],
    ['cmd 2<&- x', 'cmd x 2<&-'],
    ['cat<<EOF 1\nx\nEOF', 'cat 1 <<EOF\nx\nEOF'],
  ])('reads the words after a redirect as arguments of the command: %s', async (command, expected) => {
    expect(await parsed(command)).toBe(expected);
  });

  it.each(['git push --force > /dev/null', 'cat <<< hi -n x', 'echo x 2>&1', 'exec 3>&-', 'ls 2>&-'])(
    'parses a command with no words after its redirects as written: %s',
    async command => {
      expect(await parsed(command)).toBe(command);
    }
  );

  it.each(['kill -9> /dev/null 1', 'git clean 0<&- -fdx', 'cmd 0< f x'])(
    'leaves words it cannot place where bash reads them as written: %s',
    async command => {
      expect(await parsed(command)).toBe(command);
    }
  );

  it.each(['{ echo; } > f x', '( echo ) > f x', 'while true; do echo; done > f x'])(
    'does not parse a compound command with a word after its redirect: %s',
    async command => {
      expect(await parsed(command)).toBeNull();
    }
  );
});
