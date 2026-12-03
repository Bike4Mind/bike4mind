import { expect } from '@playwright/test';
import { readArtifactDocumentText } from './helpers/artifact-text';
import { test } from './waf-test';

// A page-flip story book in the shape the latency suite's storybook prompt produces: only the
// cover is on screen, later pages are hidden, and the style and script carry keyword-like source.
const PAGED_BOOK = `<!doctype html>
<html>
  <head>
    <style>
      .page { display: none; }
      .page.active { display: block; }
      .illustration-frame { border: 1px solid; }
    </style>
  </head>
  <body>
    <section class="page active">
      <p>A MEADOW TALE</p>
      <h1>A Pocket for the Wind</h1>
    </section>
    <section class="page">
      <h2>Page 1</h2>
      <p>Once upon a time, a little mouse found a kite.</p>
    </section>
    <section class="page" hidden>
      <h2>Page 2</h2>
      <p>The wind carried the kite over the hill.</p>
    </section>
    <nav><button>Back</button><button>Read</button></nav>
    <noscript>Enable JavaScript to read this book.</noscript>
    <script>const caption = 'children illustration';</script>
  </body>
</html>`;

test.describe('artifact preview text', () => {
  test.beforeEach(async ({ page }) => {
    await page.setContent('<iframe data-testid="inline-artifact-iframe" sandbox="allow-scripts"></iframe>');
    await page.getByTestId('inline-artifact-iframe').evaluate((frame, html) => {
      (frame as HTMLIFrameElement).srcdoc = html;
    }, PAGED_BOOK);
  });

  test('reads the hidden pages of a paged artifact', async ({ page }) => {
    const body = page.getByTestId('inline-artifact-iframe').contentFrame().locator('body');
    await expect(body.getByRole('heading', { name: 'A Pocket for the Wind' })).toBeVisible();
    // Guards the fixture: if the later pages were visible, this spec would no longer cover paging.
    expect(await body.innerText()).not.toContain('Once upon a time');

    const text = await readArtifactDocumentText(body, 5_000);

    expect(text).toContain('A Pocket for the Wind');
    expect(text).toContain('Once upon a time, a little mouse found a kite.');
    expect(text).toContain('The wind carried the kite over the hill.');
  });

  test('leaves out style, script and noscript source', async ({ page }) => {
    const body = page.getByTestId('inline-artifact-iframe').contentFrame().locator('body');
    await expect(body.getByRole('heading', { name: 'A Pocket for the Wind' })).toBeVisible();

    const text = await readArtifactDocumentText(body, 5_000);

    expect(text).not.toContain('illustration');
    expect(text).not.toContain('children');
    expect(text).not.toContain('Enable JavaScript');
  });
});
