import { describe, it, expect } from 'vitest';
import { humanizeTagSegment } from '@bike4mind/common';
import { isMarkdownSource, lakeChipLabel } from './lakeFileText';
import { labelLakeRoot } from './treeChrome';

describe('isMarkdownSource', () => {
  it('treats markdown mime types and .md names as markdown', () => {
    expect(isMarkdownSource({ mimeType: 'text/markdown', fileName: 'a' })).toBe(true);
    expect(isMarkdownSource({ mimeType: 'text/plain', fileName: 'notes.md' })).toBe(true);
  });

  it('treats extracted text from other sources as not markdown', () => {
    expect(isMarkdownSource({ mimeType: 'application/pdf', fileName: 'contract.pdf' })).toBe(false);
    expect(isMarkdownSource({ mimeType: 'text/plain', fileName: 'notes.txt' })).toBe(false);
  });
});

describe('lakeChipLabel', () => {
  const lake = { name: 'Vendor contracts', fileTagPrefix: 'vendorcontracts37467:' };

  it('shows the lake name for the lake prefix and as the root of a deeper tag', () => {
    expect(lakeChipLabel('vendorcontracts37467', lake)).toBe('Vendor contracts');
    expect(lakeChipLabel('vendorcontracts37467:agreements', lake)).toBe('Vendor contracts / agreements');
  });

  it('leaves an unrelated tag as stored', () => {
    expect(lakeChipLabel('finance:q3', lake)).toBe('finance:q3');
  });
});

describe('labelLakeRoot', () => {
  it('swaps a curated lake root for the lake name, not only a generated connector prefix', () => {
    const label = labelLakeRoot(
      { name: 'Vendor contracts', fileTagPrefix: 'vendorcontracts37467:', origin: 'curated' },
      humanizeTagSegment
    );

    expect(label('vendorcontracts37467', 0)).toBe('Vendor contracts');
    expect(label('vendorcontracts37467', 1)).not.toBe('Vendor contracts');
    expect(label('agreements', 0)).not.toBe('Vendor contracts');
  });
});
