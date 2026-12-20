import { locales } from '../src/lib/i18n/config.mjs';
import { readFile, stat } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { documents } from '../src/lib/docs/source.ts';

test('exports ready and draft articles with correct indexing behavior', async () => {
  const prefix = process.env.DOCS_BASE_PATH || '';
  const beta = process.env.DOCS_NOINDEX === '1';
  for (const { locale, slug, status, description } of documents) {
    const route = `/${locale}/docs/${slug}/`;
    const html = await readFile(new URL(`../out${route}index.html`, import.meta.url), 'utf8');
    assert.match(html, new RegExp(`<html lang="${locale}"`));
    assert.ok(html.match(/<link rel="canonical" href="([^"]+)"/)?.[1].endsWith(prefix + route), route);
    assert.equal(html.match(/<meta name="description" content="([^"]+)"/)?.[1], description.replaceAll('&', '&amp;').replaceAll('"', '&quot;'), route);
    if (status === 'ready') {
      assert.match(html, /<article[^>]*data-pagefind-body/);
      assert.equal(/<meta name="robots" content="noindex/.test(html), beta, route);
      assert.doesNotMatch(html, /日本語版は準備中|内容は準備中|Placeholder: this page/);
    } else {
      assert.match(html, /<article[^>]*data-pagefind-ignore/);
      assert.match(html, /<meta name="robots" content="noindex/);
    }
  }
});

test('exports locale overviews, the docs entry point and the missing-page response', async () => {
  for (const locale of locales) assert.ok((await stat(new URL(`../out/${locale}/index.html`, import.meta.url))).isFile());
  const html = await readFile(new URL('../out/en/docs/index.html', import.meta.url), 'utf8');
  assert.match(html, /http-equiv="refresh"/i);
  assert.ok((await stat(new URL('../out/404.html', import.meta.url))).isFile());
});
