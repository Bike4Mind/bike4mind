import type { Metadata } from 'next';
// eslint-disable-next-line no-restricted-imports -- notFound() is a server-only App Router API, not a client routing hook
import { notFound } from 'next/navigation';
import { productPreviewMetadata } from '@server/status/productPreviewMetadata';
import { isStaticAssetPath } from '../../../[[...slug]]/isStaticAssetPath';
import { SpaShell } from '../../../[[...slug]]/SpaShell';

interface PageProps {
  params: Promise<{ slug: string }>;
}

// The same client-rendered SPA as app/[[...slug]], which draws the product; this route exists only to
// put the product's link-preview tags in the server HTML, since chat unfurlers do not run JavaScript.
export default async function Page({ params }: PageProps) {
  const { slug } = await params;
  if (isStaticAssetPath(['status', 'products', slug])) notFound();
  return <SpaShell />;
}

// No `title`: the SPA moves between pages client-side, so a server-set <title> would go stale.
export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  // Loaded lazily so the database and SST config stay out of the build's page-config pass. Any failure,
  // including loading that config, costs only the preview: the page itself must still render.
  try {
    const { readProductPreview } = await import('@server/status/productPreview');
    const source = await readProductPreview(slug);
    return source ? productPreviewMetadata(source, Date.now()) : {};
  } catch {
    return {};
  }
}

// Rendered on first request and cached (the layout is force-static), refreshed at most every 60 seconds:
// the same freshness as the product file itself (pages/api/status/[file].ts serves it max-age=60).
export const revalidate = 60;
export const generateStaticParams = (): { slug: string }[] => [];
