import { SpaShell } from './SpaShell';

// The one prebuilt page every client route is served: next.config.mjs rewrites each path no other
// route, public file or rewrite serves to `/` (a fallback rewrite, so the browser keeps its URL and
// the client router draws the route). Every route therefore gets the same HTML bytes.
export default function Page() {
  return <SpaShell />;
}

export const dynamic = 'force-static';
