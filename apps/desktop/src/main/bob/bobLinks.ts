import { isAccountChangingPath } from './bobRefusals';

/**
 * The links worth following, primary navigation first, then the rest in page order, at most `max`.
 * `allowed` decides which links are same-site pages at all (see crawlLinks); this only orders,
 * drops account-changing paths and bounds the list.
 */
export function selectLinks(
  navLinks: readonly string[],
  links: readonly string[],
  allowed: (links: readonly string[]) => string[],
  max: number
): string[] {
  const out: string[] = [];
  for (const href of allowed([...navLinks, ...links])) {
    if (out.length >= max) break;
    let pathname: string;
    try {
      pathname = new URL(href).pathname;
    } catch {
      continue;
    }
    if (isAccountChangingPath(pathname) || out.includes(href)) continue;
    out.push(href);
  }
  return out;
}
