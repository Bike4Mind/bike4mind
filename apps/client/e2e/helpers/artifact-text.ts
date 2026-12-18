import type { Locator } from '@playwright/test';

// Source, not rendered content: a keyword found in a class name or script identifier says
// nothing about what the artifact shows.
const NON_CONTENT_SELECTOR = 'script, style, noscript, template';

/**
 * The text of an artifact document's `body`, hidden elements included, whitespace collapsed.
 *
 * A paged artifact (a page-flip story book) shows one page at a time, so innerText reads only
 * the visible cover; textContent keeps the hidden pages. Source-only elements are dropped first.
 * Covered by artifact-preview-text.spec.ts.
 */
export async function readArtifactDocumentText(body: Locator, timeout: number): Promise<string> {
  return body.evaluate(
    (element, selector) => {
      const copy = element.cloneNode(true) as Element;
      copy.querySelectorAll(selector).forEach(node => node.remove());
      return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
    },
    NON_CONTENT_SELECTOR,
    { timeout }
  );
}
