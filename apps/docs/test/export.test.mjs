import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('static export contains the landing page, accessible links and 404', async () => {
  const html = await readFile(new URL('../out/en/index.html', import.meta.url), 'utf8');
  assert.match(html, /<h1[^>]*>Video editing,[\s\S]*?in your own words\./);
  assert.match(html, /Framekit/);
  assert.match(html, /github\.com\/morshoto\/framekit/);
  assert.match(html, /name="viewport"/);
  assert.match(await readFile(new URL('../out/404.html', import.meta.url), 'utf8'), /Page not found/);
  const prefix = process.env.DOCS_BASE_PATH || '';
  assert.ok(html.includes(`${prefix}/_next/`), 'assets use the configured base path');
  assert.ok(html.includes(`href="${prefix}/icon.svg?`), 'icon uses the configured base path');
  assert.match(await readFile(new URL('../out/icon.svg', import.meta.url), 'utf8'), /<svg/);
});

test('exported 404 page keeps site chrome, theme, title, and recovery links', async () => {
  const prefix = process.env.DOCS_BASE_PATH || '';
  const html = await readFile(new URL('../out/404.html', import.meta.url), 'utf8');
  assert.match(html, /<title>Page not found \| Framekit Docs<\/title>/);
  assert.match(html, /name="robots" content="noindex, follow"/);
  assert.match(html, /<header[^>]*>[\s\S]*Framekit[\s\S]*Search docs[\s\S]*日本語[\s\S]*GitHub[\s\S]*<\/header>/);
  assert.match(html, /localStorage\.getItem\(&#x27;framekit-docs-theme&#x27;\)|localStorage\.getItem\('framekit-docs-theme'\)/);
  assert.match(html, /aria-label="Documentation sidebar"/);
  assert.match(html, /aria-label="Suggested pages"/);
  for (const href of ['/en/docs/introduction/', '/en/docs/quick-start/', '/en/docs/troubleshooting/', '/en/']) assert.ok(html.includes(`href="${prefix}${href}"`), `404 links to ${href}`);
  assert.doesNotMatch(html, /data-pagefind-body/);
});

test('duplicate entry points redirect without indexing landing content', async () => {
  const prefix = process.env.DOCS_BASE_PATH || '';
  for (const [path, destination] of [['index.html', '/en/'], ['en/docs/index.html', '/en/docs/introduction/']]) {
    const html = await readFile(new URL(`../out/${path}`, import.meta.url), 'utf8');
    assert.match(html, /http-equiv="refresh"/i);
    assert.ok(html.includes(`${prefix}${destination}`));
    assert.doesNotMatch(html, /Video editing,[\s\S]*?in your own words\./);
    assert.match(html, /noindex/);
  }
});
