import type { Node } from 'web-tree-sitter';
import { parseBash } from './bashParser';

const SYNTAX = new Set([
  'binary_expression',
  'case_item',
  'case_statement',
  'command',
  'command_name',
  'command_substitution',
  'comment',
  'compound_statement',
  'concatenation',
  'do_group',
  'expansion',
  'extglob_pattern',
  'file_descriptor',
  'file_redirect',
  'for_statement',
  'function_definition',
  'herestring_redirect',
  'if_statement',
  'list',
  'negated_command',
  'number',
  'pipeline',
  'program',
  'raw_string',
  'redirected_statement',
  'regex',
  'simple_expansion',
  'special_variable_name',
  'string',
  'string_content',
  'test_command',
  'test_operator',
  'unary_expression',
  'variable_assignment',
  'variable_name',
  'while_statement',
  'word',
]);

const BUILTINS = new Set(['set', 'exit', 'shift', 'true', 'false', 'echo', 'printf', 'gh', 'jq']);
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const RESERVED_VARIABLE =
  /^(?:BASH|COMP_|GLOBIGNORE|SHELLOPTS|SHLVL|BASHOPTS|ENV|PATH|IFS|CDPATH|HOME|USER|LOGNAME|PWD|OLDPWD|SHELL|TMP|LD_|DYLD_|LANG|LC_|GH_|GIT_|GITHUB_|JQ_|SSL_|CURL_|.*PROXY)/i;
const GH_READ_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  'repo view': ['-R', '--repo', '--json', '-q', '--jq'],
  'issue list': ['-R', '--repo', '--state', '-S', '--search', '-L', '--limit', '--label', '--json', '-q', '--jq'],
  'issue view': ['-R', '--repo', '--json', '-q', '--jq'],
};

function childrenOf(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null);
}

function literalArgument(node: Node): boolean {
  if (node.type === 'number' || node.type === 'raw_string' || node.type === 'string') return true;
  if (node.type === 'word') return /^[a-zA-Z0-9_./,:@+-]+$/.test(node.text);
  return false;
}

function filterExpression(node: Node): boolean {
  return (
    (node.type === 'raw_string' || node.type === 'word') &&
    !/\b(?:import|include|module|env)\b/i.test(node.text) &&
    !node.text.startsWith('-')
  );
}

function githubRead(args: readonly Node[]): boolean {
  const operation = args
    .slice(0, 2)
    .map(arg => arg.text)
    .join(' ');
  const flags = args.slice(2);
  if (operation === 'api graphql') {
    // A raw field cannot read a local file, and no operationName can select a second GraphQL operation.
    if (flags.length !== 6) return false;
    const fields = new Set<string>();
    for (let index = 0; index < flags.length; index += 2) {
      const key = flags[index];
      const value = flags[index + 1];
      if (key.text !== '-f' || value.type !== 'concatenation') return false;
      const [name, quoted] = childrenOf(value);
      if (value.namedChildCount !== 2 || !quoted || quoted.type !== 'string') return false;
      if (name.text === 'query=' && !/^"query[ ({]/.test(quoted.text)) return false;
      if (!['query=', 'owner=', 'name='].includes(name.text)) return false;
      fields.add(name.text);
    }
    return fields.size === 3;
  }
  if (!Object.hasOwn(GH_READ_OPTIONS, operation)) return false;
  const allowed = GH_READ_OPTIONS[operation];
  const offset = operation === 'issue view' && /^\d+$/.test(flags[0]?.text ?? '') ? 1 : 0;
  if ((flags.length - offset) % 2 !== 0) return false;
  for (let index = offset; index < flags.length; index += 2) {
    const flag = flags[index].text;
    const value = flags[index + 1];
    if (!allowed.includes(flag) || !literalArgument(value) || value.text.startsWith('-')) return false;
    if ((flag === '-q' || flag === '--jq') && !filterExpression(value)) return false;
  }
  return true;
}

function jqRead(args: readonly Node[]): boolean {
  let index = 0;
  while (args[index]?.text.startsWith('-')) {
    switch (args[index].text) {
      case '-r':
      case '-e':
      case '-c':
        index += 1;
        break;
      case '--arg':
      case '--argjson':
        if (!IDENTIFIER.test(args[index + 1]?.text ?? '') || !args[index + 2] || !literalArgument(args[index + 2])) {
          return false;
        }
        index += 3;
        break;
      default:
        return false;
    }
  }
  return index === args.length - 1 && filterExpression(args[index]);
}

function readOnlyCommand(node: Node, functions: ReadonlySet<string>): boolean {
  const [name, ...children] = childrenOf(node);
  if (name?.type !== 'command_name' || !IDENTIFIER.test(name.text)) return false;
  const args = children.filter(child => child.type !== 'file_redirect' && child.type !== 'herestring_redirect');
  if (name.text === 'gh') return githubRead(args);
  if (name.text === 'jq') return jqRead(args);
  if (name.text === 'set') return args.map(arg => arg.text).join(' ') === '-euo pipefail';
  if (name.text === 'exit') return args.length === 0 || (args.length === 1 && /^\d+$/.test(args[0].text));
  if (name.text === 'printf') {
    return (
      args[0]?.type === 'raw_string' &&
      !args[0].text.startsWith("'-") &&
      /^(?:[^%]|%[%sd])*$/s.test(args[0].text.slice(1, -1)) &&
      args.slice(1).every(literalArgument)
    );
  }
  if (name.text === 'echo' || functions.has(name.text)) return args.every(literalArgument);
  return ['shift', 'true', 'false'].includes(name.text) && args.length === 0;
}

export async function inspectReadOnlySkill(
  script: string
): Promise<{ locals: string[]; commands: string[] } | undefined> {
  const tree = await parseBash(script);
  if (!tree) return;
  try {
    const locals = new Set<string>();
    const functions = new Set<string>();
    const nodes: Node[] = [];
    const remaining = [tree.rootNode];
    while (remaining.length > 0) {
      const node = remaining.pop()!;
      if (!SYNTAX.has(node.type)) return;
      nodes.push(node);
      remaining.push(...childrenOf(node));
      if (node.type === 'function_definition') {
        const name = node.childForFieldName('name')?.text ?? '';
        if (!IDENTIFIER.test(name) || BUILTINS.has(name) || functions.has(name)) return;
        functions.add(name);
      }
      if (node.type === 'variable_assignment' || node.type === 'for_statement') {
        const name = node.firstNamedChild?.text ?? '';
        if (!IDENTIFIER.test(name) || RESERVED_VARIABLE.test(name)) return;
        locals.add(name);
      }
    }
    const commands: string[] = [];
    for (const node of nodes) {
      if (node.type === 'command') {
        if (!readOnlyCommand(node, functions)) return;
        commands.push(node.text.replace(/\s*\\\n\s*/g, ' '));
      }
      if (node.type === 'file_redirect' && !/^(?:[012]?>[ \t]*\/dev\/null|[012]?>&[12])$/.test(node.text)) return;
      if (node.type === 'simple_expansion' || node.type === 'expansion') {
        const name = node.firstNamedChild?.text ?? '';
        if (!locals.has(name) && !/^(?:[1-9][0-9]*|[#*])$/.test(name)) return;
        if (node.type === 'expansion' && !/^\$\{(?:[1-9]\d*:-|[A-Za-z_]\w*(?:%%\/\*|#\*\/)?)\}$/.test(node.text))
          return;
      }
      if (
        node.type === 'test_command' &&
        !/^\[\[ (?:-[zn] "\$[a-zA-Z_]\w*"|\$# -gt \d+|"\$\{1:-\}" == (?:--[a-zA-Z-]+\*|\*\/\*)) \]\]$/.test(node.text)
      )
        return;
    }
    return { locals: [...locals], commands };
  } finally {
    tree.delete();
  }
}
