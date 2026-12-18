/** A shot id made safe for a file or directory name. */
export const fileSlug = (shotId: string | undefined) => (shotId ?? 'shot').replace(/[^a-zA-Z0-9_-]/g, '-') || 'shot';
