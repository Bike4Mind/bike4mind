// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f\u0085\u2028\u2029]/;

export const LANDING_PATH_MAX_LENGTH = 512;

/**
 * Validates a stored post-sign-in landing path. Same rules as the client's `sanitizeRedirectTo`
 * (single leading `/`, no `//` or `/\`, no control characters, not `/login`), plus a length cap
 * and a backslash ban anywhere. Returns null when the value is unusable.
 */
export function sanitizeLandingPath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length < 2 || path.length > LANDING_PATH_MAX_LENGTH) return null;
  if (path[0] !== '/' || path[1] === '/' || path[1] === '\\') return null;
  if (CONTROL_CHARS.test(path) || path.includes('\\')) return null;
  const [pathOnly] = path.split(/[?#]/);
  if (pathOnly === '/login' || pathOnly.startsWith('/login/')) return null;
  return path;
}
