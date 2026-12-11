import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PRODUCT_BRAND_FILE_PATH,
  ProductBrandFrontmatterSchema,
  type ProductBrandFrontmatter,
} from '@bike4mind/common';
import { parseFrontmatter } from '@bike4mind/common/utils/frontmatter';

const MAX_BRAND_FILE_BYTES = 256 * 1024;

export type ProductBrandLoad =
  { ok: true; brand: ProductBrandFrontmatter; body: string } | { ok: false; errors: string[] };

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readBrandText(file: string): Promise<{ ok: true; text: string } | { ok: false; errors: string[] }> {
  try {
    if ((await stat(file)).size > MAX_BRAND_FILE_BYTES) {
      return { ok: false, errors: [`Brand file is larger than ${MAX_BRAND_FILE_BYTES / 1024} KB`] };
    }
    return { ok: true, text: await readFile(file, 'utf8') };
  } catch (error) {
    if (isMissingFile(error)) return { ok: false, errors: ['No brand file'] };
    return { ok: false, errors: [`Could not read the brand file: ${messageOf(error)}`] };
  }
}

/** Reads and validates `<root>/.bike4mind/marketing/brand.md`; every problem comes back as one readable line. */
export async function loadProductBrand(root: string): Promise<ProductBrandLoad> {
  const read = await readBrandText(join(root, PRODUCT_BRAND_FILE_PATH));
  if (!read.ok) return read;

  let parsed: ReturnType<typeof parseFrontmatter>;
  try {
    parsed = parseFrontmatter(read.text);
  } catch (error) {
    return { ok: false, errors: [`Front matter: ${messageOf(error)}`] };
  }

  const result = ProductBrandFrontmatterSchema.safeParse(parsed.data);
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map(
        issue => `${issue.path.map(String).join('.') || '(front matter)'}: ${issue.message}`
      ),
    };
  }
  return { ok: true, brand: result.data, body: parsed.content };
}
