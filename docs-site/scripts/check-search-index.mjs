// The search plugin writes no index, and no error, when its route settings match no page.
// Search then fails only in the reader's browser, so fail the build instead.
import { readFileSync } from 'node:fs';

const INDEX_URL = new URL('../build/search-index.json', import.meta.url);

const readIndex = () => {
  try {
    return JSON.parse(readFileSync(INDEX_URL, 'utf8'));
  } catch (error) {
    throw new Error('Docs search index is missing or unreadable. Check the search plugin options.', { cause: error });
  }
};

const documentCount = readIndex().reduce((total, section) => total + section.documents.length, 0);
if (documentCount === 0) {
  throw new Error('Docs search index has no documents. Check the search plugin options.');
}
console.log(`Docs search index has ${documentCount} entries.`);
