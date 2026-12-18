'use client';

import type { ReactNode } from 'react';
import { AppRouterCacheProvider } from '@mui/material-nextjs/v16-appRouter';
import { prefixer } from 'stylis';
import { pxToRemPlugin } from './utils/pxToRem';

// Passing stylisPlugins replaces Emotion's default list, so the vendor prefixer is listed again.
const CACHE_OPTIONS = { key: 'joy', stylisPlugins: [pxToRemPlugin, prefixer] };

/** Emotion's style cache. A client component because plugins are functions, which a server layout cannot pass. */
export function StyleCacheProvider({ children }: { children: ReactNode }) {
  return <AppRouterCacheProvider options={CACHE_OPTIONS}>{children}</AppRouterCacheProvider>;
}
