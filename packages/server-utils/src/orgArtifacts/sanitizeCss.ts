import * as csstree from 'css-tree';

export type SanitizedCss = {
  css: string;
  /** How many references to something outside the document were taken out. */
  outsideReferences: number;
};

/** Points at nothing, and stays valid wherever a url() is allowed. */
const EMPTY_URL = 'data:,';

const KEPT_URL = /^(?:data:(?:image|font|application)\/|#)/i;

/** Functions that take an address as a plain string, so it never shows up as a Url node. */
const ADDRESS_FUNCTIONS = new Set([
  'src',
  'image',
  'image-set',
  '-webkit-image-set',
  'cross-fade',
  '-webkit-cross-fade',
]);

/** Functions whose result is only known in the browser, so an address could arrive through them. */
const LATE_VALUE_FUNCTION = /^(?:var|attr|env|if|inherit|--.*)$/i;

/** The parser recurses once per bracket. No real stylesheet comes near this. */
const MAX_NESTING = 64;

const REMOVED_AT_RULES = new Set(['import', 'namespace', 'charset', 'document', '-moz-document']);

/** Text the parser could not read. It is kept only when it cannot name an address or hide one in an escape. */
const isUnsafeRawText = (value: string): boolean => /url|src|image|cross-fade|@|\\/i.test(value);

/**
 * Keep the styling and drop every reference to something outside the document: imports, remote images and
 * remote fonts. Anything the parser cannot make sense of is dropped if it might hold an address.
 */
export function sanitizeCss(source: string, context: 'stylesheet' | 'declarationList'): SanitizedCss {
  if (nestingOf(source) > MAX_NESTING) return { css: '', outsideReferences: 1 };

  let outsideReferences = 0;
  const ast = csstree.parse(source, { context, parseCustomProperty: true });

  csstree.walk(ast, {
    enter(
      node: csstree.CssNode,
      item: csstree.ListItem<csstree.CssNode> | null,
      list: csstree.List<csstree.CssNode> | null
    ) {
      if (node.type === 'Url' && !KEPT_URL.test(node.value.trim())) {
        if (node.value !== EMPTY_URL) outsideReferences += 1;
        node.value = EMPTY_URL;
        return;
      }
      if (!list || !item) return;

      if (node.type === 'Atrule' && (REMOVED_AT_RULES.has(node.name.toLowerCase()) || node.name.includes('\\'))) {
        if (node.name.toLowerCase() === 'import') outsideReferences += 1;
        list.remove(item);
        return;
      }
      if (node.type === 'Declaration' && namesHiddenAddress(node)) {
        outsideReferences += 1;
        list.remove(item);
        return;
      }
      if (node.type === 'Raw' && isUnsafeRawText(node.value)) list.remove(item);
    },
  });

  // Inside a string "<\/" still reads as "</", and the text can no longer close its style element.
  return { css: csstree.generate(ast).replace(/<\//g, '<\\/'), outsideReferences };
}

function namesHiddenAddress(declaration: csstree.Declaration): boolean {
  if (declaration.value.type === 'Raw') return isUnsafeRawText(declaration.value.value);

  return (
    csstree.find(declaration.value, node => {
      if (node.type === 'Raw') return isUnsafeRawText(node.value);
      if (node.type !== 'Function') return false;
      if (node.name.includes('\\')) return true;
      if (!ADDRESS_FUNCTIONS.has(node.name.toLowerCase())) return false;
      return (
        csstree.find(
          node,
          child =>
            (child.type === 'String' && !KEPT_URL.test(child.value.trim())) ||
            (child.type === 'Function' && LATE_VALUE_FUNCTION.test(child.name))
        ) !== null
      );
    }) !== null
  );
}

function nestingOf(css: string): number {
  let depth = 0;
  let deepest = 0;
  for (const character of css) {
    if ('({['.includes(character)) deepest = Math.max(deepest, (depth += 1));
    else if (')}]'.includes(character)) depth = Math.max(0, depth - 1);
  }
  return deepest;
}
