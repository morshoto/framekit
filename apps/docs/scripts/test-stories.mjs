import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright';

const root = resolve('storybook-static');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const path = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!path.startsWith(root + sep)) throw new Error('invalid path');
    const data = await readFile(path);
    res.writeHead(200, { 'content-type': types[extname(path)] || 'application/octet-stream' }); res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const previewUrl = (id, viewMode = 'story') => `${origin}/iframe.html?id=${id}&viewMode=${viewMode}`;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.STORYBOOK_CHROMIUM_PATH || undefined });
  await mkdir('artifacts/storybook', { recursive: true });
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage();
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 720 });
      for (const [story, title] of [['with-filename', 'preview.ts'], ['json', 'config.json']]) {
        await page.goto(`${previewUrl('content-code-block--' + story)}&globals=theme:${theme}`, { waitUntil: 'networkidle' });
        await page.getByText(title, { exact: true }).waitFor({ timeout: 5000 });
        assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
        const snippet = page.getByRole('region', { name: 'Code snippet' });
        const colors = await snippet.locator('code span').evaluateAll(tokens => tokens.map(token => getComputedStyle(token).color));
        assert.ok(new Set(colors).size > 1, `Expected highlighted tokens in ${title}`);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await snippet.locator('..').screenshot({ path: `artifacts/storybook/${title}-${theme}-${width}.png` });
      }
    }
    await page.close();
  }
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 320, height: 500 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${previewUrl('controls-button--primary')}&globals=theme:${theme}`, { waitUntil: 'networkidle' });
    const button = page.getByRole('button', { name: 'Continue' });
    await button.waitFor();
    const box = await button.boundingBox();
    assert.ok(box && box.width >= 44 && box.height >= 44, 'touch target');
    assert.equal(await page.locator('html').getAttribute('data-theme'), theme);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    await page.screenshot({ path: `artifacts/storybook/${theme}-320.png` });
    await page.close();
  }
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 320, height: 640 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const open = (id, args = '') => page.goto(
      `${previewUrl(id)}&globals=theme:${theme}${args}`,
    );

    await open('content-typography--display-and-lead');
    const title = page.getByRole('heading', { level: 1, name: 'Installation' });
    await title.waitFor();
    await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
    assert.equal(await title.evaluate(element => getComputedStyle(element).fontSize), '36px');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await open('content-typography--default-heading', '&args=level:4');
    await page.getByRole('heading', { level: 4, name: 'Preview an edit' }).waitFor();

    await open('content-typography--heading-levels');
    for (const level of [1, 2, 3, 4, 5, 6]) {
      await page.getByRole('heading', { level, name: `Heading ${level}` }).waitFor();
    }

    for (const variant of ['body', 'intro', 'lead']) {
      await open(`content-typography-text--${variant}`);
      const paragraph = page.locator('#storybook-root p');
      await paragraph.waitFor();
      assert.equal(await paragraph.evaluate(element => getComputedStyle(element).fontSize),
        { body: '16px', intro: '18px', lead: '14px' }[variant]);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  const typographyDocs = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  await typographyDocs.goto(previewUrl('content-typography--docs', 'docs'));
  await typographyDocs.getByRole('heading', { level: 1, name: 'Installation' }).waitFor();
  await typographyDocs.getByRole('combobox').selectOption({ label: '4' });
  await typographyDocs.getByRole('heading', { level: 4, name: 'Installation' }).waitFor();
  await typographyDocs.close();
  const index = JSON.parse(await readFile(resolve(root, 'index.json'), 'utf8')).entries;
  assert.equal(Object.keys(index)[0], 'start-here--docs');
  const entries = Object.values(index);
  const componentDocs = entries.filter(entry => entry.type === 'docs' && entry.id !== 'start-here--docs');
  const documentedTitles = new Set(componentDocs.map(entry => entry.title));
  for (const entry of entries.filter(entry => entry.type === 'story')) {
    assert.ok(documentedTitles.has(entry.title), `Missing Docs overview for ${entry.title}`);
  }
  const componentDirs = await readdir('src/components', { withFileTypes: true });
  for (const dir of componentDirs.filter(entry => entry.isDirectory())) {
    assert.ok(componentDocs.some(entry => entry.importPath.startsWith(`./src/components/${dir.name}/`)),
      `Missing Docs overview in ${dir.name}`);
  }

  const review = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await review.route('https://api.github.com/repos/morshoto/framekit/contributors?per_page=100',
    route => route.fulfill({ json: [] }));
  await review.route('https://api.github.com/repos/morshoto/framekit/contents/.github/FUNDING.yml',
    route => route.fulfill({ json: { encoding: 'base64', content: '' } }));

  await review.route('https://www.youtube-nocookie.com/embed/**',
    route => route.fulfill({ contentType: 'text/html', body: '<title>Sample video</title>' }));

  const manager = await review.newPage();
  await manager.goto(origin);
  const guide = manager.frameLocator('#storybook-preview-iframe');
  await guide.getByRole('heading', { level: 1, name: 'Framekit Docs' }).waitFor();
  const links = await guide.locator('a[target="_top"]').evaluateAll(elements => elements.map(link => link.href));
  assert.ok(links.length > 0, 'review guide includes direct links');
  for (const link of links) {
    const [, viewMode, id] = new URL(link).searchParams.get('path').split('/');
    assert.ok(index[id], `review guide link ${id}`);
    assert.equal(index[id].type, viewMode);
  }

  await guide.getByRole('link', { name: 'Landing page' }).click();
  await manager.waitForURL('**/?path=/story/pages-landing--default');
  await guide.getByRole('heading', { name: 'Video editing with AI' }).waitFor();
  await guide.getByRole('figure', { name: 'Framekit workflow illustration' }).waitFor();
  await manager.getByRole('button', { name: 'Viewport size', exact: true }).click();
  await manager.getByText('Small phone · 320px', { exact: true }).click();
  await manager.getByRole('button', { name: 'Theme', exact: true }).click();
  await manager.waitForFunction(() => {
    const preview = document.querySelector('#storybook-preview-iframe');
    return preview.contentWindow.innerWidth === 320 && preview.contentDocument.documentElement.dataset.theme === 'dark';
  });
  await manager.close();

  const catalog = await review.newPage();
  await catalog.setViewportSize({ width: 1024, height: 768 });
  const failures = [];
  catalog.on('pageerror', error => failures.push(error.message));
  catalog.on('console', message => { if (message.type() === 'error') failures.push(message.text()); });
  for (const { id, type, title } of entries) {
    failures.length = 0;
    await catalog.goto(previewUrl(id, type));
    if (type === 'docs') {
      const doc = catalog.locator('#storybook-docs .sbdocs-content');
      await doc.waitFor({ timeout: 10_000 });
      if (id !== 'start-here--docs') {
        await doc.getByRole('heading', { level: 1, name: title.split('/').at(-1), exact: true }).waitFor();
        assert.ok(await doc.locator(':scope > p').first().textContent(), `Missing usage description for ${title}`);
        await doc.locator('.docs-story').first().waitFor();
      }
    } else {
      // Storybook sets the final render phase after the component and any play function finish.
      const phase = await catalog.waitForFunction(() => {
        const current = globalThis.__STORYBOOK_PREVIEW__?.currentRender?.phase;
        return current === 'finished' || current === 'errored' ? current : false;
      }, null, { timeout: 10_000 });
      assert.equal(await phase.jsonValue(), 'finished', id);
      await phase.dispose();
    }
    assert.deepEqual(failures, [], id);
  }

  await catalog.goto(previewUrl('search-dialog--docs', 'docs'));
  const dialogExample = catalog.frameLocator('#iframe--search-dialog--idle');
  await dialogExample.getByRole('dialog', { name: 'Search documentation' }).waitFor();
  assert.equal(await catalog.getByRole('dialog', { name: 'Search documentation' }).count(), 0);

  await catalog.setViewportSize({ width: 320, height: 568 });
  for (const id of ['pages-landing--default', 'pages-documentation-layout--long-content']) {
    await catalog.goto(previewUrl(id));
    await catalog.getByRole('heading', { level: 1 }).waitFor();
    assert.ok(await catalog.evaluate(() => document.documentElement.scrollWidth <= innerWidth), id);
  }

  for (const [state, text] of [
    ['empty', 'No results found.'],
    ['loading', 'Searching…'],
    ['offline', 'Search unavailable.'],
    ['japanese', 'はじめに'],
  ]) {
    await catalog.goto(previewUrl(`search-dialog--${state}`));
    await catalog.getByRole('dialog').getByText(text, { exact: state !== 'offline' }).waitFor();
  }
  await review.close();
  console.log(`Storybook smoke passed for all ${Object.keys(index).length} entries, including ${componentDocs.length} component overviews`);
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
