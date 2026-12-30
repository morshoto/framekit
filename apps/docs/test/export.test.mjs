import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { articleRoute, articles } from '../src/lib/editorial.ts';

test('static export contains the landing page, accessible links and 404', async () => {
  const html = await readFile(new URL('../out/en/index.html', import.meta.url), 'utf8');
  assert.match(html, /<h1[^>]*>Video editing with AI<\/h1>/);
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
    assert.doesNotMatch(html, /Video editing with AI/);
    assert.match(html, /noindex/);
  }
});

test('exported articles and landing page render the localized GitHub star CTA', async () => {
  const enArticle = await readFile(new URL('../out/en/docs/introduction/index.html', import.meta.url), 'utf8');
  assert.match(enArticle, /<span>Star on GitHub<\/span>/);
  assert.match(enArticle, /aria-label="Support Framekit on GitHub"[^>]*data-pagefind-ignore/);
  assert.match(enArticle, /href="https:\/\/github\.com\/morshoto\/framekit"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);

  const jaArticle = await readFile(new URL('../out/ja/docs/introduction/index.html', import.meta.url), 'utf8');
  assert.match(jaArticle, /<span>GitHub でスターを付ける<\/span>/);
  assert.match(jaArticle, /aria-label="GitHub で Framekit を応援する"[^>]*data-pagefind-ignore/);
  assert.match(jaArticle, /href="https:\/\/github\.com\/morshoto\/framekit"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/);

  const landing = await readFile(new URL('../out/en/index.html', import.meta.url), 'utf8');
  assert.match(landing, /<footer[^>]*>[\s\S]*https:\/\/github\.com\/morshoto\/framekit[\s\S]*Star on GitHub[\s\S]*<\/footer>/);
});

function checkTutorialVideo(article, readmes, videoId) {
  const frames = JSDOM.fragment(article).querySelectorAll('iframe');
  assert.deepEqual(Array.from(frames, frame => frame.getAttribute('src')),
    videoId ? [`https://www.youtube-nocookie.com/embed/${videoId}`] : [], 'tutorial embed');
  if (!videoId) return;

  const watch = `https://www.youtube.com/watch?v=${videoId}`;
  const hasWatchLink = node => (node.type === 'link' && node.url === watch) || node.children?.some(hasWatchLink);
  for (const readme of readmes) {
    assert.ok(hasWatchLink(unified().use(remarkParse).parse(readme)), `missing watch link to ${watch}`);
  }
}

test('published tutorial links must match the privacy-enhanced embed in both languages', () => {
  const id = 'abcdefghijk';
  const article = '<iframe src="https://www.youtube-nocookie.com/embed/abcdefghijk"></iframe>';
  const link = '[Play](https://www.youtube.com/watch?v=abcdefghijk)';
  checkTutorialVideo(article, [link, link], id);
  assert.throws(() => checkTutorialVideo(article, [link, link.replace(id, 'abcdefghijx')], id), /watch/);
  assert.throws(() => checkTutorialVideo(article, ['`' + link + '`', link], id), /watch/);
  assert.throws(() => checkTutorialVideo(article.replace('-nocookie', ''), [link, link], id), /embed/);
  assert.throws(() => checkTutorialVideo(article, [link, link], undefined), /embed/);
});

test('the three-shot tutorial matches the approved preview and both README links', async () => {
  const route = '/en/blog/make-your-first-ai-edited-video/';
  const prefix = process.env.DOCS_BASE_PATH || '';
  const page = path => readFile(new URL('../out' + path, import.meta.url), 'utf8');
  const article = await page(route + 'index.html');
  const guide = await page('/en/docs/your-first-video/index.html');
  assert.match(article, /three-shot edit/i);
  assert.ok(article.includes('href="' + prefix + '/en/docs/your-first-video/#three-shots-in-nine-seconds"'));
  for (const text of ['@morshoto/framekit@0.3.2', '@modelcontextprotocol/sdk@1.32.2', '216 frames', 'node edit.mjs']) {
    assert.ok(guide.includes(text), text);
  }
  for (const file of ['orrery.py', 'score.py', 'build-sources.sh', 'edit.mjs', 'verify.py', 'deny-connect.cjs']) {
    assert.ok(guide.includes('/examples/orrery/' + file), file);
    assert.ok((await page('/examples/orrery/' + file)).length > 0);
  }
  const entry = articles.find(item => articleRoute(item) === route);
  assert.ok(entry);
  const readmes = [];
  for (const file of ['README.md', 'README.ja.md']) {
    const readme = await readFile(new URL('../../../' + file, import.meta.url), 'utf8');
    assert.ok(readme.includes('https://morshoto.github.io/framekit' + route));
    readmes.push(readme);
  }
  checkTutorialVideo(article, readmes, entry.videoId);
});
