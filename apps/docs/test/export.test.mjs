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

test('exported articles and landing page render the localized GitHub star CTA', async () => {
  const enArticle = await readFile(new URL('../out/en/docs/introduction/index.html', import.meta.url), 'utf8');
  assert.match(enArticle, /Was this guide helpful\? Support Framekit by giving it a star on GitHub\./);
  assert.match(enArticle, /aria-label="Support Framekit on GitHub"[^>]*data-pagefind-ignore/);
  assert.match(enArticle, /href="https:\/\/github\.com\/morshoto\/framekit"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);

  const jaArticle = await readFile(new URL('../out/ja/docs/introduction/index.html', import.meta.url), 'utf8');
  assert.match(jaArticle, /このガイドは役に立ちましたか？GitHub でスターを付けて Framekit を応援できます。/);
  assert.match(jaArticle, /aria-label="GitHub で Framekit を応援する"[^>]*data-pagefind-ignore/);
  assert.match(jaArticle, /href="https:\/\/github\.com\/morshoto\/framekit"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);

  const landing = await readFile(new URL('../out/en/index.html', import.meta.url), 'utf8');
  assert.match(landing, /<footer[^>]*>[\s\S]*https:\/\/github\.com\/morshoto\/framekit[\s\S]*Star on GitHub[\s\S]*<\/footer>/);
});

test('both READMEs lead to the captioned first-video walkthrough', async () => {
  const route = '/en/blog/make-your-first-ai-edited-video/';
  const prefix = process.env.DOCS_BASE_PATH || '';
  const html = await readFile(new URL(`../out${route}index.html`, import.meta.url), 'utf8');
  const player = html.match(/<video\b[\s\S]*?<\/video>/)?.[0];
  assert.ok(player, 'the published article has a video player');
  assert.match(player, /\bcontrols=""/);
  assert.match(player, /\bpreload="none"/);
  assert.ok(player.includes(`src="${prefix}/videos/first-headless-video.mp4"`));
  assert.ok(player.includes(`poster="${prefix}/videos/first-headless-video.jpg"`));
  assert.ok(player.includes(`src="${prefix}/videos/first-headless-video.en.vtt"`));
  assert.match(player, /kind="captions"/);
  assert.match(html, /headless walkthrough uses the published Framekit v0\.2\.6 package/);
  assert.ok(html.includes(`href="${prefix}/en/docs/your-first-video/"`));
  for (const file of ['README.md', 'README.ja.md']) {
    const readme = await readFile(new URL(`../../../${file}`, import.meta.url), 'utf8');
    assert.ok(readme.includes(`https://morshoto.github.io/framekit${route}`), `${file} links to the watch page`);
  }
});
