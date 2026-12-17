import type { PrismTheme } from 'prism-react-renderer';

/** Muted syntax colors. Values live in src/css/custom.css so one theme serves light and dark. */
export const codeTheme: PrismTheme = {
  plain: { color: 'var(--docs-code-text)', backgroundColor: 'var(--docs-surface)' },
  styles: [
    { types: ['comment', 'prolog', 'doctype', 'cdata'], style: { color: 'var(--docs-muted)', fontStyle: 'italic' } },
    { types: ['punctuation', 'operator'], style: { color: 'var(--docs-muted)' } },
    {
      types: ['keyword', 'atrule', 'important', 'tag', 'selector', 'function', 'class-name'],
      style: { color: 'var(--docs-code-keyword)' },
    },
    { types: ['string', 'char', 'attr-value', 'regex', 'inserted'], style: { color: 'var(--docs-code-string)' } },
    {
      types: ['number', 'boolean', 'constant', 'symbol', 'variable', 'parameter', 'attr-name'],
      style: { color: 'var(--docs-code-value)' },
    },
    { types: ['deleted'], style: { color: 'var(--docs-code-deleted)' } },
  ],
};
