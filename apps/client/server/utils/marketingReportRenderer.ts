import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';

// marked v15 passes raw HTML through; sanitize-html is the security boundary.
export function renderMarkdown(md: string): string {
  return marked.parse(md, { async: false }) as string;
}

export interface ReportSanitizeOptions {
  /**
   * Keep images whose `src` is a `data:` URL of an image type (PNG, JPEG, GIF, WebP or SVG), so a
   * report can carry its charts inline. For Overwatch marketing reports, which render in a
   * script-less sandboxed iframe. Off by default: the what's-new emails share this sanitizer, and
   * most mail clients drop `data:` images.
   */
  allowDataImages?: boolean;
}

/**
 * The `data:` image types {@link ReportSanitizeOptions.allowDataImages} keeps. An `<img>` never
 * runs script, SVG included, so these are inert where they render; anything else - `data:text/html`
 * and the like - loses its `src`.
 */
const DATA_IMAGE_SRC = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)[;,]/i;

export function sanitizeReportHtml(html: string, options: ReportSanitizeOptions = {}): string {
  const { allowDataImages = false } = options;
  return sanitizeHtml(html, {
    allowedTags: [
      'p',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'ul',
      'ol',
      'li',
      'blockquote',
      'code',
      'pre',
      'a',
      'table',
      'thead',
      'tbody',
      'tr',
      'td',
      'th',
      'strong',
      'em',
      'hr',
      'br',
      'span',
      'div',
      'figure',
      'figcaption',
      'img',
    ],
    allowedAttributes: {
      '*': ['class'],
      a: ['href', 'title'],
      // Markdown-embedded images (`![](...)`) in what's-new emails; the hero image is
      // concatenated raw upstream, so without this only markdown images were silently dropped.
      img: ['src', 'alt', 'width', 'height'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: {
      a: ['http', 'https', 'mailto'],
      // No javascript: image srcs, and data: only when the caller opts in: by default only
      // remotely hosted images, matching the hero image.
      img: allowDataImages ? ['http', 'https', 'data'] : ['http', 'https'],
    },
    ...(allowDataImages && {
      transformTags: {
        // The scheme list can only allow data: as a whole, so the image types are checked here.
        // The src is compared the way sanitize-html compares schemes: without whitespace or
        // control characters, which browsers ignore in a URL.
        img: (tagName: string, attribs: sanitizeHtml.Attributes) => {
          const src = [...(attribs.src ?? '')].filter(c => c > ' ').join('');
          if (/^data:/i.test(src) && !DATA_IMAGE_SRC.test(src)) {
            const kept = { ...attribs };
            delete kept.src;
            return { tagName, attribs: kept };
          }
          return { tagName, attribs };
        },
      },
    }),
    disallowedTagsMode: 'discard',
  });
}

export function renderAndSanitize(md: string, options: ReportSanitizeOptions = {}): string {
  return sanitizeReportHtml(renderMarkdown(md), options);
}
