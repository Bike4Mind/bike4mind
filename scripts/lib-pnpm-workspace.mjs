// Reads and rewrites the `overrides:` block of pnpm-workspace.yaml. The block is a flat
// map, so a line-based parser keeps comments elsewhere in the file and needs no YAML dependency.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BLOCK_START = /^overrides:\s*$/;
const ENTRY = /^ {2}("(?:[^"\\]|\\.)*"|[^\s:"][^:]*?)\s*:\s*("(?:[^"\\]|\\.)*"|\S.*?)\s*$/;

function unquote(token) {
  return token.startsWith('"') ? JSON.parse(token) : token;
}

export function parseOverrides(text) {
  const overrides = {};
  let inBlock = false;
  for (const line of text.split('\n')) {
    if (BLOCK_START.test(line)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!line.startsWith(' ')) break;
    const m = line.match(ENTRY);
    // A silent stop here would let renderOverrides drop every pin after this line.
    if (!m) throw new Error(`Unparseable line in the pnpm-workspace.yaml overrides block: ${line}`);
    overrides[unquote(m[1])] = unquote(m[2]);
  }
  return overrides;
}

const packageName = key => key.replace(/^(@?[^@]+).*$/, '$1');

// Each override's reason lives in the comment lines directly above it. A comment group before
// the first entry and followed by a blank line is the block's header; one after the last entry
// is its footer.
function collectComments(blockLines) {
  const header = [];
  const byKey = new Map();
  const byName = new Map();
  let pending = [];
  let seenEntry = false;
  for (const line of blockLines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) {
      pending.push(line);
    } else if (trimmed === '') {
      if (!seenEntry && pending.length > 0) header.push(...pending, '');
      if (!seenEntry) pending = [];
    } else {
      const m = line.match(ENTRY);
      if (!m) continue;
      seenEntry = true;
      if (pending.length > 0) {
        const key = unquote(m[1]);
        byKey.set(key, pending);
        const name = packageName(key);
        byName.set(name, [...(byName.get(name) ?? []), { key, comment: pending }]);
      }
      pending = [];
    }
  }
  return { header, footer: pending, byKey, byName };
}

export function renderOverrides(text, overrides) {
  const lines = text.split('\n');
  const start = lines.findIndex(l => BLOCK_START.test(l));
  let end = start + 1;
  while (start !== -1 && end < lines.length && (lines[end].startsWith(' ') || lines[end].trim() === '')) end++;
  const { header, footer, byKey, byName } = collectComments(start === -1 ? [] : lines.slice(start + 1, end));

  // A raised floor changes its key, so fall back to the package name; each comment is emitted once.
  const emitted = new Set();
  const block = ['overrides:', ...header];
  for (const [key, value] of Object.entries(overrides)) {
    const fallback = byName
      .get(packageName(key))
      ?.find(candidate => !(candidate.key in overrides) && !emitted.has(candidate.comment));
    const comment = byKey.get(key) ?? fallback?.comment;
    if (comment && !emitted.has(comment)) {
      block.push(...comment);
      emitted.add(comment);
    }
    block.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  }
  block.push(...footer);

  if (start === -1) return text.replace(/\n*$/, '\n') + block.join('\n') + '\n';
  const trailingBlank = lines[end - 1]?.trim() === '' ? [''] : [];
  return [...lines.slice(0, start), ...block, ...trailingBlank, ...lines.slice(end)].join('\n');
}

export function readOverrides(path) {
  return existsSync(path) ? parseOverrides(readFileSync(path, 'utf8')) : {};
}

export function writeOverrides(path, overrides) {
  writeFileSync(path, renderOverrides(readFileSync(path, 'utf8'), overrides));
}
