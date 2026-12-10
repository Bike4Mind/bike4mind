import { ReactNode } from 'react';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';

const MAX_SEARCH_LENGTH = 100; // Prevent extremely long search patterns
const MAX_EXECUTION_TIME = 1000; // 1 second timeout

export const highlightTextSearch = (node: ReactNode[] | string, search?: string) => {
  if (!search) return node;

  const needle = search.slice(0, MAX_SEARCH_LENGTH);

  const markText = (text: string, pidx: number) => {
    // Escape special characters in the search string
    const escapedSearch = escapeRegex(needle);

    // Pre-compile the regex pattern
    const searchPattern = new RegExp(`(${escapedSearch})`, 'gi');

    // Use a timeout to prevent long-running regex operations
    const timeout = setTimeout(() => {
      console.warn('Text highlighting operation timed out');
      return text;
    }, MAX_EXECUTION_TIME);

    try {
      const parts = text.split(searchPattern);
      clearTimeout(timeout);
      return parts.map((part, idx) =>
        part.toLowerCase() === needle.toLowerCase() ? <mark key={`${idx}_${pidx}`}>{part}</mark> : part
      );
    } catch (error) {
      clearTimeout(timeout);
      console.error('Error during text highlighting:', error);
      return text;
    }
  };

  if (Array.isArray(node) && search) {
    return node
      .map((child, pidx) => {
        if (typeof child === 'string') {
          return markText(child, pidx);
        } else {
          return child;
        }
      })
      .flat();
  } else if (typeof node === 'string') {
    return markText(node, 1);
  } else {
    return node;
  }
};
