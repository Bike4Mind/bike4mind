/** The site's name as the user typed it, without the scheme or path; the input itself if unparseable. */
export function siteHost(url: string): string {
  try {
    return new URL(url.includes('://') ? url : `https://${url}`).hostname || url;
  } catch {
    return url;
  }
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}
